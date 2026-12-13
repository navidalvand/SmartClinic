import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateCost, parsePriceBook, safeLedgerFields } from "../../apps/api/src/telemetry";
import {
  dispatchInbound,
  type MessagingChannelAdapter,
  type NormalizedInboundMessage,
} from "../../apps/api/src/channels";
import { LoggingNotificationProvider } from "../../apps/api/src/notifications";

const price = {
  model: "fixture-mini",
  inputPerMillion: "0.75",
  cachedInputPerMillion: "0.075",
  outputPerMillion: "4.50",
};
const book = parsePriceBook({
  revision: "fixture-v1",
  effectiveDate: "2000-01-01",
  currency: "USD",
  sourceUrl: "https://example.invalid/pricing",
  rates: [price],
});

test("OBS-01 decimal estimated cost subtracts cached input once, not twice, at exact precision", () => {
  assert.equal(
    estimateCost({ inputTokens: 640, cachedInputTokens: 128, outputTokens: 20 }, price),
    "0.000483600000000000",
  );
  assert.equal(
    estimateCost(
      { inputTokens: 1, cachedInputTokens: 0, outputTokens: 0 },
      { ...price, inputPerMillion: "0.000000000001" },
    ),
    "0.000000000000000001",
  );
  const fields = safeLedgerFields(
    {
      traceId: randomUUID(),
      stage: "summary",
      provider: "openai",
      model: price.model,
      status: "SUCCEEDED",
      durationMs: 41.9,
      attempt: 1,
      inputTokens: 640,
      cachedInputTokens: 128,
      outputTokens: 20,
    },
    book,
  );
  assert.equal(fields.costUsd, "0.000483600000000000");
  assert.equal(fields.costKind, "ESTIMATED");
  assert.equal(fields.priceRevision, "fixture-v1");
  assert.equal(fields.durationMs, 42);
});

test("OBS-02 malformed or missing usage and absent prices stay unknown", () => {
  for (const usage of [
    { inputTokens: 2, outputTokens: 1 },
    { inputTokens: 2, outputTokens: 1, cachedInputTokens: 3 },
    { inputTokens: 2.5, outputTokens: 1, cachedInputTokens: 0 },
  ])
    assert.equal(estimateCost(usage, price), null);

  const base = {
    traceId: randomUUID(),
    stage: "chat" as const,
    provider: "openai" as const,
    model: "unknown-model",
    status: "FAILED" as const,
    durationMs: 12,
    attempt: 1,
    errorCode: "RAW PATIENT TEXT [fixture]",
    inputTokens: 23,
    outputTokens: 7,
    cachedInputTokens: 0,
    rawPrompt: "never record me",
    toolName: "PRIVATE TOOL ARGUMENT",
  };
  const fields = safeLedgerFields(base, book);
  assert.equal(fields.costKind, "UNKNOWN");
  assert.equal(fields.costUsd, null);
  assert.equal(fields.errorCode, "UNCLASSIFIED_ERROR");
  assert.equal(fields.toolName, null);
  assert.doesNotMatch(JSON.stringify(fields), /RAW PATIENT TEXT|never record me|PRIVATE TOOL ARGUMENT/);

  const mock = safeLedgerFields({ ...base, provider: "mock", model: price.model }, book);
  assert.equal(mock.costUsd, null);
});

test("OBS-02 rejects duplicate pricing IDs, ambiguous date and excessive decimal precision", () => {
  assert.throws(() => parsePriceBook({ ...book, rates: [price, price] }));
  assert.throws(() => parsePriceBook({ ...book, effectiveDate: "2001-02-29" }));
  assert.throws(() => parsePriceBook({ ...book, rates: [{ ...price, inputPerMillion: "0.0000000000001" }] }));
});

test("EXT-01 code-registered fake channel invokes the same engine contract as web", async () => {
  const actor = { userId: randomUUID(), displayName: "Synthetic Patient", role: "PATIENT" as const };
  const id = randomUUID();
  const normalized: NormalizedInboundMessage = {
    channel: "telegram",
    externalEventId: "verified-fixture-1",
    traceId: randomUUID(),
    text: "Book a visit",
    receivedAt: "2026-01-01T01:00:00.000Z",
    verifiedIdentity: { channel: "telegram", actor },
  };
  const adapter: MessagingChannelAdapter<{ conversationId: string }> = {
    async verifyAndNormalize() {
      return normalized;
    },
    async send() {
      return { status: "ACCEPTED" };
    },
  };
  const engine = async (
    who: { userId: string },
    message: NormalizedInboundMessage,
    conversationId: string,
  ) => {
    assert.equal(who.userId, actor.userId);
    assert.equal(conversationId, id);
    return { traceId: message.traceId, text: message.text };
  };
  assert.deepEqual(await dispatchInbound(adapter, { conversationId: id }, engine), {
    traceId: normalized.traceId,
    text: normalized.text,
  });
  const web = {
    ...adapter,
    async verifyAndNormalize() {
      return {
        ...normalized,
        channel: "web",
        verifiedIdentity: { ...normalized.verifiedIdentity, channel: "web" },
      };
    },
  };
  assert.deepEqual(await dispatchInbound(web, { conversationId: id }, engine), {
    traceId: normalized.traceId,
    text: normalized.text,
  });

  const spoofed = {
    ...adapter,
    async verifyAndNormalize() {
      return { ...normalized, channel: "web" }; // identity was verified for a different channel
    },
  };
  await assert.rejects(dispatchInbound(spoofed, { conversationId: id }, engine), {
    code: "INVALID_CHANNEL_MESSAGE",
  });
});

test("EXT-02 logging adapter has no recipient, template variable or provider-payload output", async () => {
  const provider = new LoggingNotificationProvider();
  const target = randomUUID();
  const logs: unknown[] = [];
  const original = console.info;
  console.info = (line: unknown) => {
    logs.push(line);
  };
  try {
    const deliveryId = randomUUID();
    assert.deepEqual(
      await provider.send({
        deliveryId,
        recipientRef: target,
        template: "APPOINTMENT_REMINDER",
        locale: "en",
        variables: {},
        idempotencyKey: "fixture",
      }),
      { status: "accepted" },
    );
    LoggingNotificationProvider.recordAccepted(deliveryId);
    assert.equal(logs.length, 1);
    assert.equal(JSON.parse(String(logs[0])).deliveryId, deliveryId);
    assert.ok(!String(logs[0]).includes(target));
  } finally {
    console.info = original;
  }
});
