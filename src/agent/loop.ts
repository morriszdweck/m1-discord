import type { Llm, LlmContentPart, LlmMessage, ToolCall } from "./types.js";
import { validateSchema } from "./schema.js";
import { autoCompactMessages, DEFAULT_AUTOCOMPACT_TOKENS, isContextLengthError } from "../context.js";
import { getTool, toolSpecs } from "../discord/tools/index.js";
import { ToolError, type ToolContext } from "../discord/tools/types.js";
import { describeAction, truncate } from "../text.js";
import type { PendingAction } from "../store.js";
import type { Logger } from "../logger.js";

export interface TurnUsage {
  prompt: number;
  completion: number;
}

export interface TurnResult {
  text: string;
  steps: number;
  toolCalls: number;
  pending: PendingAction[];
  usage: TurnUsage;
  ms: number;
  /** True when the model hit the output-token cap at least once during this turn. */
  truncated: boolean;
  /** True when the run was aborted (stop requested). */
  stopped?: boolean;
  /** True when a tool ended the turn silently (e.g. ignore_message): do not post anything. */
  silent?: boolean;
}

/** Generous output budget: with thinking on "high", 1.8k tokens is spent before the first tool call. */
const TURN_MAX_TOKENS = 8_000;
const CONFIRM_PHRASE_MAX_TOKENS = 800;
/** How many times a length-capped reply is nudged to continue before the turn gives up gracefully. */
const MAX_LENGTH_NUDGES = 3;

export interface RunTurnOptions {
  llm: Llm;
  ctx: ToolContext;
  system: string;
  /** Text prompt, or multimodal parts when the user attached images. */
  user: string | LlmContentPart[];
  logger: Logger;
  sessionId?: string;
  /** Read-only run: only non-mutating tools are offered, and mutating calls are refused. */
  readOnly?: boolean;
  /** Abort signal: checked before every model call and every tool call. */
  signal?: AbortSignal;
  /** Compacts older tool steps once the estimated prompt reaches this many tokens (0 disables). */
  autoCompactTokens?: number;
}

interface ToolOutcome {
  result: Record<string, unknown>;
  pending?: PendingAction;
}

function truncateResult(value: unknown): string {
  try {
    return truncate(JSON.stringify(value), 5_000);
  } catch {
    return JSON.stringify({ ok: false, error: "tool result was not serialisable" });
  }
}

/** Executes one tool call with validation, authorisation, and the confirmation gate. */
export async function runTool(
  ctx: ToolContext,
  name: string,
  rawArgs: unknown,
  options: { confirmed?: boolean; readOnly?: boolean } = {},
): Promise<ToolOutcome> {
  const tool = getTool(name);
  if (!tool) {
    return { result: { ok: false, error: `Unknown tool "${name}".` } };
  }

  let args: Record<string, unknown>;
  try {
    args = validateSchema(tool.schema, rawArgs);
  } catch (err) {
    return { result: { ok: false, error: `Invalid arguments for ${name}: ${(err as Error).message}` } };
  }

  if (options.readOnly && (tool.write || tool.destructive || tool.staffOnly || tool.silent || tool.readOnlyExcluded)) {
    return {
      result: {
        ok: false,
        error: "This is a read-only check-up run: you can look, not change. Mention what should be fixed in your report instead.",
      },
    };
  }
  if (tool.ownerOnly && !ctx.isOwner) {
    return { result: { ok: false, error: "Only the owner can run that." } };
  }
  if ((tool.write || tool.staffOnly) && !ctx.isOwner && !ctx.isTrusted) {
    return {
      result: {
        ok: false,
        error:
          "Only the owner, trusted users, or server admins (Manage Server / Administrator) can change server settings. You can still answer questions and chat.",
      },
    };
  }

  if (tool.destructive && !ctx.config.autoApproveDestructive && !options.confirmed) {
    const summary = describeAction(name, args);
    const pending = await ctx.addPending(name, args, summary);
    return {
      pending,
      result: {
        ok: false,
        confirmation_required: true,
        pending_id: pending.id,
        summary,
        note: "Nothing happened yet. Tell the user precisely what will happen and that they must reply 'yes' in this channel to approve (or 'no' to cancel). If the request looks harmful, abusive, or recklessly destructive, say so plainly and do not push for a yes.",
      },
    };
  }

  try {
    const data = await tool.execute(ctx, args);
    ctx.logger.info("tool executed", { tool: name, guildId: ctx.guildId, actor: ctx.userId, confirmed: Boolean(options.confirmed) });
    return { result: { ok: true, data } };
  } catch (err) {
    if (err instanceof ToolError) {
      return { result: { ok: false, error: err.message } };
    }
    ctx.logger.error("tool threw", {
      tool: name,
      err: (err as Error).message,
      stack: (err as Error).stack?.split("\n").slice(0, 4).join(" | "),
    });
    return { result: { ok: false, error: `The Discord call failed: ${(err as Error).message}` } };
  }
}

function fallbackConfirmation(pending: PendingAction[]): string {
  const lines = pending.map((p) => `• ${p.summary} (id ${p.id})`);
  return [
    "This needs your confirmation:",
    ...lines,
    "",
    "Reply **yes** to proceed or **no** to cancel.",
  ].join("\n");
}

const KEEP_RECENT_TOOL_RESULTS = 5;
const OLD_TOOL_RESULT_CHARS = 400;

/**
 * Token efficiency: each step re-sends the whole conversation, so old tool outputs would otherwise
 * be paid for again and again. Keep the most recent tool results intact; trim everything older to
 * a short stub the model can re-fetch if it really still needs it.
 */
export function compactOldToolResults(messages: LlmMessage[]): void {
  let kept = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== "tool") continue;
    kept += 1;
    if (kept > KEEP_RECENT_TOOL_RESULTS && typeof m.content === "string" && m.content.length > OLD_TOOL_RESULT_CHARS) {
      m.content = `${m.content.slice(0, OLD_TOOL_RESULT_CHARS)}…[trimmed to save tokens; call the tool again if you need this data]`;
    }
  }
}

export async function runTurn(options: RunTurnOptions): Promise<TurnResult> {
  const started = Date.now();
  const { llm, ctx, logger } = options;
  const sessionId = options.sessionId ?? ctx.channelId;

  let messages: LlmMessage[] = [
    { role: "system", content: options.system },
    { role: "user", content: options.user },
  ];

  const autoCompactTokens = options.autoCompactTokens ?? DEFAULT_AUTOCOMPACT_TOKENS;
  let compactionSummary = "";
  const pending: PendingAction[] = [];
  const usage: TurnUsage = { prompt: 0, completion: 0 };
  let text = "";
  let steps = 0;
  let toolCallCount = 0;
  let truncated = false;
  let emptyReplies = 0;
  const specs = toolSpecs(Boolean(options.readOnly));
  const signal = options.signal;

  /** Ends the turn early (stop requested): drops any confirmation this turn created. */
  const stoppedResult = (): TurnResult => {
    for (const p of pending) {
      void ctx.store?.removePending?.(ctx.guildId, p.id)?.catch?.(() => undefined);
    }
    pending.length = 0;
    return {
      text: "Stopped by request.",
      steps,
      toolCalls: toolCallCount,
      pending,
      usage,
      ms: Date.now() - started,
      truncated,
      stopped: true,
    };
  };

  // No step cap: a turn keeps going until the model gives a final answer, it is stopped, or
  // the output-length guard trips.
  let lengthNudges = 0;
  for (let step = 1; ; step++) {
    if (signal?.aborted) return stoppedResult();
    compactOldToolResults(messages);
    // Automatic context compaction: if the prompt is approaching the budget, drop older complete
    // tool steps and keep a bounded tool log in the system message.
    if (autoCompactTokens > 0) {
      const compacted = autoCompactMessages(messages, {
        baseSystem: options.system,
        tools: specs,
        budgetTokens: autoCompactTokens,
        summary: compactionSummary,
      });
      if (compacted.compacted) {
        messages = compacted.messages;
        compactionSummary = compacted.summary;
        logger.info("auto-compacted context", {
          step,
          guildId: ctx.guildId,
          droppedUnits: compacted.droppedUnits,
          estimateBefore: compacted.estimateBefore,
          estimateAfter: compacted.estimateAfter,
        });
      }
    }
    steps = step;
    let response;
    let contextRetried = false;
    for (;;) {
      try {
        response = await llm.chat({ messages, tools: specs, sessionId, maxTokens: TURN_MAX_TOKENS, signal });
        break;
      } catch (err) {
        if (signal?.aborted) return stoppedResult();
        // Fallback: if the provider says the request is too long (our estimate may be off),
        // compact aggressively and retry once instead of surfacing a context-length error.
        if (!contextRetried && autoCompactTokens > 0 && isContextLengthError(err)) {
          contextRetried = true;
          const forced = autoCompactMessages(messages, {
            baseSystem: options.system,
            tools: specs,
            budgetTokens: autoCompactTokens,
            summary: compactionSummary,
            force: true,
          });
          if (forced.compacted) {
            messages = forced.messages;
            compactionSummary = forced.summary;
            logger.warn("provider rejected context length; auto-compacted and retrying", {
              step,
              guildId: ctx.guildId,
              droppedUnits: forced.droppedUnits,
              estimateBefore: forced.estimateBefore,
              estimateAfter: forced.estimateAfter,
            });
            continue;
          }
        }
        throw err;
      }
    }
    usage.prompt += response.usage?.promptTokens ?? 0;
    usage.completion += response.usage?.completionTokens ?? 0;
    if (signal?.aborted) return stoppedResult();

    const calls: ToolCall[] = response.toolCalls ?? [];
    messages.push({
      role: "assistant",
      content: response.content || null,
      ...(calls.length > 0 ? { tool_calls: calls } : {}),
    });
    if (calls.length === 0) {
      // Cut off by the output-token limit before the model could act: tell it to continue.
      if (response.finishReason === "length") {
        truncated = true;
        lengthNudges += 1;
        if (lengthNudges > MAX_LENGTH_NUDGES) {
          logger.warn("model kept hitting the output-token cap; ending the turn", {
            step,
            guildId: ctx.guildId,
            completionTokens: response.usage?.completionTokens,
          });
          return {
            text:
              text.trim() ||
              "My reply kept getting cut off by the output length limit. Try asking for something narrower, or break it into a few smaller steps.",
            steps,
            toolCalls: toolCallCount,
            pending,
            usage,
            ms: Date.now() - started,
            truncated,
          };
        }
        logger.warn("model hit the output-token cap; asking it to continue", {
          step,
          guildId: ctx.guildId,
          completionTokens: response.usage?.completionTokens,
        });
        messages.push({
          role: "user",
          content:
            "Your previous output was cut off by the length limit before you finished. Continue from where you left off. If there are actions to take, call the tools now instead of describing what you plan to do.",
        });
        continue;
      }
      lengthNudges = 0;
      if (response.content?.trim()) text = response.content;
      // An empty "stop" reply is usually a glitch; give the model one nudge before answering generically.
      if (!response.content?.trim() && emptyReplies === 0) {
        emptyReplies += 1;
        logger.warn("model returned an empty reply; nudging it once", { step, guildId: ctx.guildId });
        messages.push({
          role: "user",
          content:
            "You returned an empty message. Reply to the user now. If the task is not finished, keep calling tools until it is, then summarise the result.",
        });
        continue;
      }
      return {
        text: text.trim() || "I'm here. What do you need?",
        steps,
        toolCalls: toolCallCount,
        pending,
        usage,
        ms: Date.now() - started,
        truncated,
      };
    }

    lengthNudges = 0;
    if (response.content?.trim()) text = response.content;
    for (const call of calls) {
      if (signal?.aborted) return stoppedResult();
      toolCallCount += 1;
      let parsed: unknown = {};
      try {
        parsed = JSON.parse(call.function.arguments || "{}");
      } catch {
        parsed = {};
      }
      logger.debug("tool call", { tool: call.function.name, guildId: ctx.guildId });
      const tool = getTool(call.function.name);
      const outcome = await runTool(ctx, call.function.name, parsed, { readOnly: options.readOnly });
      if (signal?.aborted) return stoppedResult();
      if (outcome.pending) pending.push(outcome.pending);
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        name: call.function.name,
        content: truncateResult(outcome.result),
      });
      // A silent tool (ignore_message) ends the turn right here with no reply posted.
      if (tool?.silent && outcome.result.ok) {
        return {
          text: "",
          silent: true,
          steps,
          toolCalls: toolCallCount,
          pending,
          usage,
          ms: Date.now() - started,
          truncated,
        };
      }
    }

    if (pending.length > 0) {
      if (signal?.aborted) return stoppedResult();
      // One last, tool-free pass so the reply is in M1's voice, then hand off to the confirmation UI.
      try {
        const phrasing = await llm.chat({ messages, sessionId, maxTokens: CONFIRM_PHRASE_MAX_TOKENS, signal });
        usage.prompt += phrasing.usage?.promptTokens ?? 0;
        usage.completion += phrasing.usage?.completionTokens ?? 0;
        if (signal?.aborted) return stoppedResult();
        text = phrasing.content.trim() || fallbackConfirmation(pending);
      } catch {
        if (signal?.aborted) return stoppedResult();
        text = fallbackConfirmation(pending);
      }
      return { text, steps, toolCalls: toolCallCount, pending, usage, ms: Date.now() - started, truncated };
    }
  }
}
