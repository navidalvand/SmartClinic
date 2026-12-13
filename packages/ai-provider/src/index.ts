/**
 * Minimal server-only transport. OpenAI Chat Completions' strict tools and
 * JSON schema responses are documented at:
 * https://developers.openai.com/api/docs/guides/function-calling
 * https://developers.openai.com/api/docs/guides/structured-outputs?api-mode=chat
 * No SDK debug, redirects, provider payload logging, or implicit fallback.
 */
export type ProviderMode = "mock" | "openai";
export type Stage = "chat" | "safety" | "summary";
export type Usage = {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
};
export type ProviderCode =
  | "PROVIDER_CONFIGURATION"
  | "PROVIDER_TIMEOUT"
  | "PROVIDER_TRANSPORT"
  | "PROVIDER_RATE_LIMIT"
  | "PROVIDER_UNAVAILABLE"
  | "PROVIDER_REJECTED"
  | "PROVIDER_MALFORMED"
  | "PROVIDER_REFUSED"
  | "PROVIDER_TRUNCATED";

export class ProviderError extends Error {
  constructor(
    public readonly code: ProviderCode,
    public readonly model: string | null = null,
    public readonly usage?: Usage,
  ) {
    super(code);
    this.name = "ProviderError";
  }
}

export type JsonSchema = Record<string, unknown>;
export type StructuredRequest = {
  name: string;
  schema: JsonSchema;
  system: string;
  input: unknown;
  maxOutputTokens?: number;
  timeoutMs?: number;
};
export type ToolSpec = { name: string; description: string; parameters: JsonSchema };
export type ToolRequest = Omit<StructuredRequest, "name" | "schema"> & {
  tools: readonly ToolSpec[];
};
type CallResult<T> = { value: T; model: string; usage: Usage };
export type RequestedTool = { name: string; args: unknown };
type Fetch = typeof globalThis.fetch;
type Config = { apiKey: string; models: Record<Stage, string> };

const endpoint = "https://api.openai.com/v1/chat/completions";
const modelPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/;
const maxResponse = 64 * 1024;
let inFlight = 0;
const maxInFlight = () => {
  const count = Number(process.env.AI_MAX_IN_FLIGHT);
  return Number.isInteger(count) && count >= 1 && count <= 12 ? count : 4;
};
const invalid = (model: string, usage?: Usage) => new ProviderError("PROVIDER_MALFORMED", model, usage);

export function providerMode(env = process.env): ProviderMode {
  const name = env.AI_PROVIDER ?? "mock";
  if (name !== "mock" && name !== "openai") throw new ProviderError("PROVIDER_CONFIGURATION");
  return name;
}

export function configuredModel(stage: Stage, env = process.env): string | null {
  if (providerMode(env) === "mock") return "mock-v1";
  const model = env[`AI_${stage.toUpperCase()}_MODEL`];
  return model && modelPattern.test(model) ? model : null;
}

function readConfig(env = process.env): Config {
  const apiKey = env.AI_API_KEY?.trim();
  const chat = configuredModel("chat", env);
  const safety = configuredModel("safety", env);
  const summary = configuredModel("summary", env);
  if (!apiKey || !chat || !safety || !summary || providerMode(env) !== "openai") {
    throw new ProviderError("PROVIDER_CONFIGURATION");
  }
  return { apiKey, models: { chat, safety, summary } };
}

export function assertProviderConfig(env = process.env): void {
  if (providerMode(env) === "openai") readConfig(env);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function int(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

async function parseBody(response: Response, model: string): Promise<Record<string, unknown>> {
  if (!response.body) throw invalid(model);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxResponse) {
        void reader.cancel().catch(() => undefined);
        throw invalid(model);
      }
      chunks.push(value);
    }
    const result = asRecord(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if (!result) throw invalid(model);
    return result;
  } finally {
    reader.releaseLock();
  }
}

function callError(status: number): ProviderCode {
  if (status === 429) return "PROVIDER_RATE_LIMIT";
  if (status === 408 || status === 504) return "PROVIDER_TIMEOUT";
  if (status >= 500) return "PROVIDER_UNAVAILABLE";
  return "PROVIDER_REJECTED";
}

function requestUsage(body: Record<string, unknown>): Usage {
  const u = asRecord(body.usage);
  const details = asRecord(u?.prompt_tokens_details);
  const inputTokens = int(u?.prompt_tokens);
  const outputTokens = int(u?.completion_tokens);
  const cached = int(details?.cached_tokens);
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens: cached !== null && inputTokens !== null && cached <= inputTokens ? cached : null,
  };
}

export function createOpenAiProvider(config: Config, http: Fetch = globalThis.fetch) {
  async function call(
    stage: Stage,
    req: Pick<StructuredRequest, "system" | "input" | "maxOutputTokens" | "timeoutMs">,
    options: Record<string, unknown>,
  ): Promise<{ message: Record<string, unknown>; model: string; usage: Usage }> {
    const model = config.models[stage];
    const timeoutMs = Math.max(1, Math.min(20_000, req.timeoutMs ?? 8000));
    const signal = AbortSignal.timeout(timeoutMs);
    if (inFlight >= maxInFlight()) throw new ProviderError("PROVIDER_RATE_LIMIT", model);
    inFlight++;
    try {
      const response = await http(endpoint, {
        method: "POST",
        redirect: "error",
        signal,
        headers: {
          authorization: `Bearer ${config.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model,
          store: false,
          max_completion_tokens: Math.max(16, Math.min(req.maxOutputTokens ?? 600, 1600)),
          messages: [
            { role: "system", content: req.system },
            { role: "user", content: JSON.stringify(req.input) },
          ],
          ...options,
        }),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw new ProviderError(callError(response.status), model);
      }
      const payload = await parseBody(response, model);
      const usage = requestUsage(payload);
      // Only a valid provider model identifier (never arbitrary response text) crosses telemetry.
      const actual =
        typeof payload.model === "string" && modelPattern.test(payload.model) ? payload.model : model;
      const choice =
        Array.isArray(payload.choices) && payload.choices.length === 1 ? asRecord(payload.choices[0]) : null;
      const message = asRecord(choice?.message);
      if (!message) throw invalid(actual, usage);
      if (message.refusal || choice?.finish_reason === "content_filter") {
        throw new ProviderError("PROVIDER_REFUSED", actual, usage);
      }
      if (choice?.finish_reason === "length") {
        throw new ProviderError("PROVIDER_TRUNCATED", actual, usage);
      }
      if (choice?.finish_reason !== "tool_calls" && choice?.finish_reason !== "stop") {
        throw invalid(actual, usage);
      }
      return { message, model: actual, usage };
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      if (signal.aborted) throw new ProviderError("PROVIDER_TIMEOUT", model);
      if (error instanceof SyntaxError) throw invalid(model);
      throw new ProviderError("PROVIDER_TRANSPORT", model);
    } finally {
      inFlight--;
    }
  }

  return {
    async structured(stage: Stage, req: StructuredRequest): Promise<CallResult<unknown>> {
      const { message, model, usage } = await call(stage, req, {
        response_format: {
          type: "json_schema",
          json_schema: { name: req.name, strict: true, schema: req.schema },
        },
      });
      if (message.tool_calls || typeof message.content !== "string") throw invalid(model, usage);
      try {
        return { value: JSON.parse(message.content) as unknown, model, usage };
      } catch {
        throw invalid(model, usage);
      }
    },
    async tools(req: ToolRequest): Promise<CallResult<RequestedTool[]>> {
      const allowed = new Set(req.tools.map((spec) => spec.name));
      const { message, model, usage } = await call("chat", req, {
        tool_choice: "required",
        parallel_tool_calls: false,
        tools: req.tools.map((tool) => ({ type: "function", function: { ...tool, strict: true } })),
      });
      const calls = message.tool_calls;
      if (!Array.isArray(calls) || calls.length !== 1) throw invalid(model, usage);
      const item = asRecord(calls[0]);
      const fn = asRecord(item?.function);
      if (
        item?.type !== "function" ||
        typeof fn?.name !== "string" ||
        !allowed.has(fn.name) ||
        typeof fn.arguments !== "string" ||
        fn.arguments.length > 2000
      ) {
        throw invalid(model, usage);
      }
      try {
        return { value: [{ name: fn.name, args: JSON.parse(fn.arguments) as unknown }], model, usage };
      } catch {
        throw invalid(model, usage);
      }
    },
  };
}

export function callStructured(stage: Stage, req: StructuredRequest): Promise<CallResult<unknown>> {
  return createOpenAiProvider(readConfig()).structured(stage, req);
}

export function callTools(req: ToolRequest): Promise<CallResult<RequestedTool[]>> {
  return createOpenAiProvider(readConfig()).tools(req);
}
