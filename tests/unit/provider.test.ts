import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  assertProviderConfig,
  createOpenAiProvider,
  ProviderError,
  type ToolSpec,
} from "../../packages/ai-provider/src/index";

const secret = "synthetic-key-not-for-network";
const config = {
  apiKey: secret,
  models: { chat: "chat-fixture-v1", safety: "safety-fixture-v1", summary: "summary-fixture-v1" },
};
const schema = {
  type: "object",
  properties: { decision: { type: "string" } },
  required: ["decision"],
  additionalProperties: false,
};
const request = {
  name: "deterministic_fixture",
  schema,
  system: "Safety classification",
  input: { text: "synthetic patient text" },
};
const response = (message: unknown, finish_reason = "stop") =>
  Response.json({
    model: "configured-actual-v1",
    choices: [{ finish_reason, message }],
    usage: { prompt_tokens: 120, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 30 } },
  });

test("real adapter transport witness: strict typed response, bounded expiry, no redirects and storage opt-out", async () => {
  const fake: typeof fetch = async (url, init) => {
    assert.equal(url, "https://api.openai.com/v1/chat/completions");
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal);
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer " + secret);
    const payload = JSON.parse(String(init?.body));
    assert.equal(payload.model, "safety-fixture-v1");
    assert.equal(payload.store, false);
    assert.deepEqual(payload.response_format, {
      type: "json_schema",
      json_schema: { strict: true, name: request.name, schema },
    });
    return response({ content: JSON.stringify({ decision: "UNCERTAIN" }) });
  };
  const out = await createOpenAiProvider(config, fake).structured("safety", request);
  assert.deepEqual(out, {
    value: { decision: "UNCERTAIN" },
    model: "configured-actual-v1",
    usage: { inputTokens: 120, outputTokens: 10, cachedInputTokens: 30 },
  });
});

test("real adapter transport witness: native strict scoped tool, disallowed names never forwarded", async () => {
  const tool: ToolSpec = {
    name: "get_clinic_faq",
    description: "approved FAQ lookup",
    parameters: { type: "object", required: [], properties: {}, additionalProperties: false },
  };
  const fake: typeof fetch = async (_url, init) => {
    const payload = JSON.parse(String(init?.body));
    assert.equal(payload.tool_choice, "required");
    assert.equal(payload.parallel_tool_calls, false);
    assert.equal(payload.tools[0].function.strict, true);
    return response(
      { tool_calls: [{ type: "function", function: { name: "get_clinic_faq", arguments: "{}" } }] },
      "tool_calls",
    );
  };
  assert.deepEqual((await createOpenAiProvider(config, fake).tools({ ...request, tools: [tool] })).value, [
    { name: "get_clinic_faq", args: {} },
  ]);
  await assert.rejects(
    createOpenAiProvider(config, async () =>
      response(
        { tool_calls: [{ type: "function", function: { name: "unsafe_action", arguments: "{}" } }] },
        "tool_calls",
      ),
    ).tools({ ...request, tools: [tool] }),
    (error) => error instanceof ProviderError && error.code === "PROVIDER_MALFORMED",
  );
});

test("SAFE-05 and OBS-02 transport failures retain sanitized code and available usage only", async () => {
  const cases: ReadonlyArray<[typeof fetch, string]> = [
    [async () => new Response("private response body", { status: 503 }), "PROVIDER_UNAVAILABLE"],
    [async () => new Response("private response body", { status: 429 }), "PROVIDER_RATE_LIMIT"],
    [async () => response({ refusal: "private response body" }), "PROVIDER_REFUSED"],
    [async () => response({ content: "private response body" }), "PROVIDER_MALFORMED"],
    [async () => response({ content: "{}" }, "length"), "PROVIDER_TRUNCATED"],
    [async () => new Response("a".repeat(70_000)), "PROVIDER_MALFORMED"],
    [
      async () => {
        throw new Error("private response body");
      },
      "PROVIDER_TRANSPORT",
    ],
  ];
  for (const [fake, code] of cases) {
    await assert.rejects(createOpenAiProvider(config, fake).structured("summary", request), (e) => {
      assert.ok(e instanceof ProviderError);
      assert.equal(e.code, code);
      assert.equal(e.message, code);
      return true;
    });
  }
  assert.throws(() => assertProviderConfig({ AI_PROVIDER: "openai" }), ProviderError);
  assert.doesNotThrow(() => assertProviderConfig({ AI_PROVIDER: "mock" }));
});

test("OBS-03 provider bounds concurrent calls before sending, then releases permits", async () => {
  const prior = process.env.AI_MAX_IN_FLIGHT;
  process.env.AI_MAX_IN_FLIGHT = "2";
  let sends = 0;
  let unblock!: () => void;
  const gate = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const transport: typeof fetch = async () => {
    sends++;
    await gate;
    return response({ content: "{}" });
  };
  const instance = createOpenAiProvider(config, transport);
  const a = instance.structured("safety", request);
  const b = instance.structured("safety", request);
  try {
    await assert.rejects(
      instance.structured("safety", request),
      (error) => error instanceof ProviderError && error.code === "PROVIDER_RATE_LIMIT",
    );
    assert.equal(sends, 2);
  } finally {
    unblock();
    await Promise.all([a, b]);
    if (prior === undefined) delete process.env.AI_MAX_IN_FLIGHT;
    else process.env.AI_MAX_IN_FLIGHT = prior;
  }
  await instance.structured("safety", request);
  assert.equal(sends, 3);
});
