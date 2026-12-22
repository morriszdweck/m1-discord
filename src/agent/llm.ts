import { randomUUID } from "node:crypto";
import type { Logger } from "../logger.js";
import { toWellFormed } from "../text.js";
import { LlmError } from "./types.js";
import type {
  Llm,
  LlmContent,
  LlmMessage,
  LlmRequest,
  LlmResponse,
  LlmTextPart,
  LlmUsage,
  ToolCall,
  ToolSpec,
} from "./types.js";

export interface GoClientOptions {
  apiKey: string;
  baseUrl: string;
  model: string;
  reasoningEffort?: string;
  logger: Logger;
  timeoutMs?: number;
  maxAttempts?: number;
  fetchImpl?: typeof fetch;
}

interface RawToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: unknown };
}

interface RawChoiceMessage {
  content?: string | Array<{ type?: string; text?: string }> | null;
  tool_calls?: RawToolCall[];
}

interface RawChatResponse {
  model?: string;
  choices?: Array<{ message?: RawChoiceMessage; finish_reason?: string }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  error?: { message?: string; type?: string };
}

function contentToText(content: RawChoiceMessage["content"]): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/** Text of a stored message (image data URLs are skipped; prompt estimates count them separately). */
function messageText(content: LlmContent | null): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((part): part is LlmTextPart => part.type === "text")
      .map((part) => part.text)
      .join("\n");
  }
  return "";
}

function normalizeToolCalls(raw: RawToolCall[] | undefined): ToolCall[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((call) => call?.function?.name)
    .map((call, index) => ({
      id: call.id || `call_${randomUUID().slice(0, 8)}_${index}`,
      type: "function" as const,
      function: {
        name: String(call.function?.name),
        arguments:
          typeof call.function?.arguments === "string"
            ? call.function.arguments
            : JSON.stringify(call.function?.arguments ?? {}),
      },
    }));
}

function usageFrom(raw: RawChatResponse["usage"]): LlmUsage | undefined {
  if (!raw) return undefined;
  return {
    promptTokens: raw.prompt_tokens,
    completionTokens: raw.completion_tokens,
    totalTokens: raw.total_tokens,
  };
}

export class GoClient implements Llm {
  readonly model: string;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly fetchImpl: typeof fetch;
  private dropReasoning = false;
  private readonly defaultSession = randomUUID();

  constructor(private readonly options: GoClientOptions) {
    this.model = options.model;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.maxAttempts = options.maxAttempts ?? 4;
    this.fetchImpl = options.fetchImpl ?? fetch;
    void this.resolveModel();
  }

  async chat(request: LlmRequest): Promise<LlmResponse> {
    const body: Record<string, unknown> = {
      model: this.model,
      messages: request.messages,
      max_tokens: request.maxTokens ?? 1600,
      temperature: request.temperature ?? 0.6,
    };
    if (request.tools?.length) {
      body.tools = request.tools;
      body.tool_choice = "auto";
    }
    const effort = this.options.reasoningEffort?.trim();
    if (effort && effort !== "off" && !this.dropReasoning) {
      body.reasoning_effort = effort;
    }

    let lastError: unknown;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        return await this.once(body, request.sessionId ?? this.defaultSession, request.signal);
      } catch (err) {
        lastError = err;
        if (request.signal?.aborted) throw err; // stopped by the user: do not retry
        if (err instanceof LlmError) {
          // Older/other-compatible endpoints may reject reasoning_effort. Drop it and retry once.
          if (
            err.status === 400 &&
            !this.dropReasoning &&
            /reasoning|thinking|unsupported (parameter|field)/i.test(err.message)
          ) {
            this.dropReasoning = true;
            delete body.reasoning_effort;
            this.options.logger.warn("provider rejected reasoning_effort; continuing without it");
            attempt -= 1;
            continue;
          }
          if (err.status === 401 || err.status === 403) throw err;
          if (err.status !== 429 && err.status < 500) throw err;
          if (attempt === this.maxAttempts) throw err;
          const wait =
            err.retryAfterMs ??
            Math.min(30_000, 700 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 300);
          this.options.logger.warn("llm request failed, retrying", {
            attempt,
            status: err.status,
            waitMs: wait,
          });
          await new Promise((r) => setTimeout(r, wait));
          continue;
        }
        if (attempt === this.maxAttempts) throw err;
        await new Promise((r) => setTimeout(r, 500 * attempt));
      }
    }
    throw lastError instanceof Error ? lastError : new LlmError("LLM request failed", 500);
  }

  private async once(body: Record<string, unknown>, sessionId: string, externalSignal?: AbortSignal): Promise<LlmResponse> {
    const url = `${this.options.baseUrl}/chat/completions`;
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal =
      externalSignal && typeof AbortSignal.any === "function"
        ? AbortSignal.any([timeoutSignal, externalSignal])
        : (externalSignal ?? timeoutSignal);
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.options.apiKey}`,
          "user-agent": "discord-agent/1.0 (+personal-use)",
          "x-opencode-session": sessionId,
        },
        // Replace lone surrogates (e.g. emoji cut by prompt shortening): strict upstream JSON
        // parsers (Muse Ember) reject them with "unexpected end of hex escape".
        body: JSON.stringify(body, (_key, value) => (typeof value === "string" ? toWellFormed(value) : value)),
        signal,
      });
    } catch (err) {
      throw new LlmError(`network error: ${(err as Error).message}`, 0);
    }

    const text = await response.text();
    if (!response.ok) {
      let message = text.slice(0, 600);
      try {
        const parsed = JSON.parse(text) as { error?: { message?: string } | string };
        if (typeof parsed.error === "string") message = parsed.error;
        else if (parsed.error?.message) message = parsed.error.message;
      } catch {
        /* keep raw */
      }
      const retryAfter = Number.parseFloat(response.headers.get("retry-after") ?? "");
      throw new LlmError(
        `HTTP ${response.status}: ${message}`,
        response.status,
        Number.isFinite(retryAfter) ? retryAfter * 1000 : undefined,
      );
    }

    let parsed: RawChatResponse;
    try {
      parsed = JSON.parse(text) as RawChatResponse;
    } catch {
      throw new LlmError(`invalid JSON from provider: ${text.slice(0, 200)}`, response.status);
    }

    const choice = parsed.choices?.[0];
    if (!choice?.message) throw new LlmError("provider returned no choices", response.status);

    return {
      content: contentToText(choice.message.content).trim(),
      toolCalls: normalizeToolCalls(choice.message.tool_calls),
      usage: usageFrom(parsed.usage),
      model: parsed.model ?? this.model,
      finishReason: choice.finish_reason,
    };
  }

  private async resolveModel(): Promise<void> {
    try {
      const response = await this.fetchImpl(`${this.options.baseUrl}/models`, {
        headers: { authorization: `Bearer ${this.options.apiKey}`, "user-agent": "discord-agent/1.0" },
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) return;
      const body = (await response.json()) as { data?: Array<{ id?: string; name?: string }> };
      const ids = (body.data ?? []).map((m) => m.id).filter((id): id is string => Boolean(id));
      if (ids.includes(this.model)) return;
      const wanted = this.model.toLowerCase().replace(/[^a-z0-9]/g, "");
      const match = ids.find((id) => id.toLowerCase().replace(/[^a-z0-9]/g, "").includes(wanted));
      if (match) {
        this.options.logger.warn("configured model not found; using closest match", { configured: this.model, using: match });
        (this as { model: string }).model = match;
      }
    } catch {
      /* non-fatal */
    }
  }

  /** Quota meters for `/agent usage`. */
  usageUrl(): string {
    if (/opencode\.ai/.test(this.options.baseUrl)) return "https://opencode.ai/inference/go/v1/usage";
    return `${this.options.baseUrl}/usage`;
  }

  async usage(): Promise<unknown> {
    const response = await this.fetchImpl(this.usageUrl(), {
      headers: {
        authorization: `Bearer ${this.options.apiKey}`,
        "user-agent": "discord-agent/1.0",
      },
      signal: AbortSignal.timeout(15_000),
    });
    const text = await response.text();
    if (!response.ok) throw new LlmError(`usage HTTP ${response.status}: ${text.slice(0, 200)}`, response.status);
    return JSON.parse(text);
  }
}

/**
 * Deterministic offline model used with MOCK_LLM=1. It can still call one read-only tool
 * so the tool pipeline is exercised without spending inference quota.
 */
export class MockLlm implements Llm {
  readonly model = "mock/offline";
  private calls = 0;

  async chat(request: LlmRequest): Promise<LlmResponse> {
    this.calls += 1;
    const last = [...request.messages].reverse().find((m) => m.role === "user");
    const prompt = messageText(last?.content ?? null).slice(0, 400);
    if (this.calls % 3 === 1 && request.tools?.some((t) => t.function.name === "list_channels")) {
      return {
        content: "",
        model: this.model,
        toolCalls: [
          { id: "mock_1", type: "function", function: { name: "list_channels", arguments: "{}" } },
        ],
      };
    }
    return {
      content: `[mock] I heard: ${prompt || "(nothing)"}. Set OPENCODE_API_KEY to use the real agent.`,
      toolCalls: [],
      model: this.model,
    };
  }
}
