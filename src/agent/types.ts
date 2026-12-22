export type ChatRole = "system" | "user" | "assistant" | "tool";

export interface LlmTextPart {
  type: "text";
  text: string;
}

export interface LlmImageUrlPart {
  type: "image_url";
  image_url: { url: string; detail?: "auto" | "low" | "high" };
}

/** OpenAI-compatible multimodal content parts (used for user attachments). */
export type LlmContentPart = LlmTextPart | LlmImageUrlPart;

/** System/tool/assistant messages are strings; user messages may carry image parts. */
export type LlmContent = string | LlmContentPart[];

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface LlmMessage {
  role: ChatRole;
  content: LlmContent | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface JsonSchema {
  type: string;
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: Array<string | number | boolean>;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  additionalProperties?: boolean;
}

export interface ToolSpec {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: JsonSchema;
  };
}

export interface LlmUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface LlmRequest {
  messages: LlmMessage[];
  tools?: ToolSpec[];
  maxTokens?: number;
  temperature?: number;
  /** Stable id used for provider-side prompt caching. */
  sessionId?: string;
  /** Aborts the in-flight request (used by /agent stop). */
  signal?: AbortSignal;
}

export interface LlmResponse {
  content: string;
  toolCalls: ToolCall[];
  usage?: LlmUsage;
  model: string;
  finishReason?: string;
}

export interface Llm {
  readonly model: string;
  chat(request: LlmRequest): Promise<LlmResponse>;
}

export class LlmError extends Error {
  override name = "LlmError";
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}
