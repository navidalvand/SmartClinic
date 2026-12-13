import { readFileSync } from "node:fs";
import { z } from "zod";
import { db } from "./db";

const money = z.string().regex(/^(0|[1-9]\d{0,5})(\.\d{1,12})?$/);
const model = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/);
const rates = z
  .object({
    model: model,
    inputPerMillion: money,
    cachedInputPerMillion: money,
    outputPerMillion: money,
  })
  .strict();

const priceBookSchema = z
  .object({
    revision: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/),
    effectiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    currency: z.literal("USD"),
    sourceUrl: z.string().url(),
    rates: z.array(rates).max(100),
  })
  .strict()
  .superRefine((config, ctx) => {
    const date = new Date(config.effectiveDate + "T00:00:00Z");
    if (Number.isNaN(date.valueOf()) || !date.toISOString().startsWith(config.effectiveDate)) {
      ctx.addIssue({ code: "custom", message: "Invalid price date." });
    }
    if (new Set(config.rates.map((item) => item.model)).size !== config.rates.length) {
      ctx.addIssue({ code: "custom", message: "Duplicate pricing model." });
    }
  });
export type PriceBook = z.infer<typeof priceBookSchema>;
export type TokenUsage = {
  inputTokens?: number | null;
  outputTokens?: number | null;
  cachedInputTokens?: number | null;
};

const TOKEN_LIMIT = 2_147_483_647;
const token = (input: unknown): number | null =>
  typeof input === "number" && Number.isSafeInteger(input) && input >= 0 && input <= TOKEN_LIMIT
    ? input
    : null;
const RATE_SCALE = 10n ** 12n;
const COST_SCALE = 10n ** 18n;
const toRateUnits = (value: string): bigint => {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole!) * RATE_SCALE + BigInt(fraction.padEnd(12, "0"));
};

export function parsePriceBook(raw: unknown): PriceBook {
  return priceBookSchema.parse(raw);
}

// Prices are decimal strings in USD per million tokens, with up to 12
// decimals. Multiplying by integer counts therefore produces exact USD at 18
// decimals. Never count cached input twice or silently assume its count zero.
export function estimateCost(usage: TokenUsage, rate: z.infer<typeof rates>): string | null {
  const input = token(usage.inputTokens);
  const output = token(usage.outputTokens);
  const cached = token(usage.cachedInputTokens);
  if (input === null || output === null || cached === null || cached > input) return null;
  const parsed = rates.safeParse(rate);
  if (!parsed.success) return null;
  const config = parsed.data;
  const units =
    BigInt(input - cached) * toRateUnits(config.inputPerMillion) +
    BigInt(cached) * toRateUnits(config.cachedInputPerMillion) +
    BigInt(output) * toRateUnits(config.outputPerMillion);
  return `${units / COST_SCALE}.${(units % COST_SCALE).toString().padStart(18, "0")}`;
}

let loaded: { path: string; book: PriceBook } | undefined;
export function configuredPriceBook(): PriceBook | undefined {
  const path = process.env.AI_PRICE_CONFIG_PATH;
  if (!path) return undefined;
  if (loaded?.path === path) return loaded.book;
  const source = readFileSync(path, "utf8");
  if (source.length > 200_000) throw new Error("Configured pricing file is too large.");
  const book = parsePriceBook(JSON.parse(source));
  loaded = { path, book };
  return book;
}

type Stage = "turn" | "chat" | "safety" | "tool" | "summary" | "reminder" | "database";
type Status = "SUCCEEDED" | "FAILED" | "SKIPPED";
type Provider = "openai" | "mock" | "system";
export type StepEvent = TokenUsage & {
  traceId: string;
  stage: Stage;
  provider: Provider;
  model?: string | null;
  status: Status;
  durationMs: number;
  attempt: number;
  errorCode?: string | null;
  toolName?: string | null;
  promptVersion?: string | null;
  toolSchemaVersion?: string | null;
};
const stages = new Set<Stage>(["turn", "chat", "safety", "tool", "summary", "reminder", "database"]);
const states = new Set<Status>(["SUCCEEDED", "FAILED", "SKIPPED"]);
const providers = new Set<Provider>(["openai", "mock", "system"]);
const errors = new Set([
  "PROVIDER_ERROR",
  "PROVIDER_TIMEOUT",
  "PROVIDER_RATE_LIMIT",
  "PROVIDER_UNAVAILABLE",
  "PROVIDER_REFUSED",
  "PROVIDER_INVALID_RESPONSE",
  "PROVIDER_NOT_CONFIGURED",
  "PROVIDER_CONFIGURATION",
  "PROVIDER_TRANSPORT",
  "PROVIDER_REJECTED",
  "PROVIDER_MALFORMED",
  "PROVIDER_TRUNCATED",
  "TIMEOUT",
  "RATE_LIMITED",
  "INVALID_RESPONSE",
  "UNAVAILABLE",
  "TOOL_BUDGET",
  "TOOL_NOT_ALLOWED",
  "TOOL_INVALID_ARGUMENTS",
  "TOOL_FAILED",
  "OUTCOME_UNKNOWN",
  "EMERGENCY",
  "UNCERTAIN",
  "SAFE",
  "TURN_TIMEOUT",
  "TURN_TOO_LARGE",
  "TURN_ABANDONED",
  "REQUEST_TOO_LARGE",
  "NOT_FOUND",
  "SLOT_CONFLICT",
  "SUMMARY_SCHEMA_INVALID",
  "SUMMARY_NOT_GROUNDED",
  "SUMMARY_SOURCE_TOO_LARGE",
  "SUMMARY_SOURCE_INVALID",
  "LEASE_EXHAUSTED",
  "JOB_ERROR",
  "JOB_STALE",
  "MOCK_FAILURE",
  "SKIPPED_TOO_SOON",
  "SKIPPED_STALE",
  "SKIPPED_PREFERENCE",
]);
const tools = new Set([
  "list_doctors",
  "get_availability",
  "get_clinic_faq",
  "list_my_appointments",
  "get_my_appointment",
  "propose_booking",
  "propose_reschedule",
  "propose_cancellation",
]);
const version = z.string().regex(/^(v\d{1,4}|[a-z-]{1,24}-v\d{1,4})$/);
const trace = z.string().uuid();

export function safeLedgerFields(step: StepEvent, book?: PriceBook) {
  if (
    !trace.safeParse(step.traceId).success ||
    !stages.has(step.stage) ||
    !states.has(step.status) ||
    !providers.has(step.provider) ||
    !Number.isFinite(step.durationMs) ||
    step.durationMs < 0 ||
    !Number.isSafeInteger(step.attempt) ||
    step.attempt < 1 ||
    step.attempt > 100
  ) {
    throw new Error("Invalid operational event.");
  }
  const modelId = model.safeParse(step.model);
  const modelName = modelId.success ? modelId.data : null;
  const inputTokens = token(step.inputTokens);
  const outputTokens = token(step.outputTokens);
  const cached = token(step.cachedInputTokens);
  const cachedInputTokens = inputTokens !== null && cached !== null && cached <= inputTokens ? cached : null;
  const rate =
    book?.effectiveDate &&
    book.effectiveDate <= new Date().toISOString().slice(0, 10) &&
    step.provider === "openai"
      ? book.rates.find((item) => item.model === modelName)
      : undefined;
  const costUsd = rate ? estimateCost({ inputTokens, outputTokens, cachedInputTokens }, rate) : null;
  const prompt = version.safeParse(step.promptVersion);
  const schema = version.safeParse(step.toolSchemaVersion);
  return {
    traceId: step.traceId,
    stage: step.stage,
    provider: step.provider,
    model: modelName,
    promptVersion: prompt.success ? prompt.data : "v1",
    toolSchemaVersion: schema.success ? schema.data : "v1",
    status: step.status,
    attempt: step.attempt,
    durationMs: Math.min(TOKEN_LIMIT, Math.round(step.durationMs)),
    inputTokens,
    outputTokens,
    cachedInputTokens,
    priceRevision: rate ? book!.revision : null,
    costUsd,
    costKind: costUsd === null ? "UNKNOWN" : "ESTIMATED",
    errorCode:
      step.errorCode && errors.has(step.errorCode)
        ? step.errorCode
        : step.status === "FAILED"
          ? "UNCLASSIFIED_ERROR"
          : null,
    toolName: step.toolName && tools.has(step.toolName) ? step.toolName : null,
  };
}

export async function writeAiStep(step: StepEvent, book = configuredPriceBook()): Promise<void> {
  const fields = safeLedgerFields(step, book);
  await db.query(
    `WITH run AS (
       INSERT INTO ai_runs (trace_id) VALUES ($1)
       ON CONFLICT (trace_id) DO UPDATE SET trace_id = excluded.trace_id RETURNING id
     )
     INSERT INTO ai_steps (
        run_id,stage,provider,model_id,prompt_version,tool_schema_version,status,attempt,
        latency_ms,input_tokens,output_tokens,cached_input_tokens,price_revision,cost_usd,
        cost_kind,error_code,tool_name
     )
     SELECT id,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17 FROM run`,
    [
      fields.traceId,
      fields.stage,
      fields.provider,
      fields.model,
      fields.promptVersion,
      fields.toolSchemaVersion,
      fields.status,
      fields.attempt,
      fields.durationMs,
      fields.inputTokens,
      fields.outputTokens,
      fields.cachedInputTokens,
      fields.priceRevision,
      fields.costUsd,
      fields.costKind,
      fields.errorCode,
      fields.toolName,
    ],
  );
}

// Best-effort sanitized recording, outside clinical transactions: a telemetry
// outage must not disclose raw errors or undo a committed appointment.
export async function recordAiStep(step: StepEvent): Promise<void> {
  try {
    await writeAiStep(step);
  } catch {
    console.error(JSON.stringify({ event: "operational_ledger_write_failed" }));
  }
}
