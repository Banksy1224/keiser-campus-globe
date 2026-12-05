import assert from "node:assert/strict";
import test from "node:test";
import { createAnthropicChatWithClient } from "@tanstack/ai-anthropic";
import { CONCIERGE_MODEL, createApp, createConciergeAdapter } from "./index.js";

const PAGES_ORIGIN = "https://banksy1224.github.io";

function listen(app) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
    server.on("error", reject);
  });
}

async function withServer(options, fn) {
  const app = createApp(options);
  const server = await listen(app);
  const { port } = server.address();
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

function postChat(base, { origin, body, headers } = {}) {
  const reqHeaders = { "content-type": "application/json", ...(headers ?? {}) };
  if (origin) reqHeaders.origin = origin;
  return fetch(`${base}/api/chat`, {
    method: "POST",
    headers: reqHeaders,
    body: body === undefined ? "{}" : body,
  });
}

function chatBody(content = "nursing in Miami") {
  return JSON.stringify({
    apiKey: "sk-ant-client-supplied",
    messages: [
      { role: "assistant", content: "Hi! I'm your Keiser admissions guide." },
      { role: "user", content },
    ],
    campuses: [
      {
        id: "miami",
        name: "Keiser University Miami",
        city: "Miami",
        region: "Florida",
        programs: ["Nursing, AS"],
      },
      {
        id: "orlando",
        name: "Keiser University Orlando",
        city: "Orlando",
        region: "Florida",
        programs: [],
      },
    ],
  });
}

function streamEvents(model, text) {
  async function* events() {
    yield {
      type: "message_start",
      message: {
        id: "msg_test",
        model,
        usage: { input_tokens: 12, output_tokens: 1 },
      },
    };
    yield {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    };
    yield {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text },
    };
    yield { type: "content_block_stop", index: 0 };
    yield {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 8 },
    };
    yield { type: "message_stop" };
  }
  return events();
}

/**
 * TanStack AI's Anthropic adapter calls `client.beta.messages.create`.
 * This stands in for that call so the test never reaches Anthropic.
 */
function mockAnthropicClient(respond) {
  const calls = [];
  const client = {
    beta: {
      messages: {
        async create(params) {
          calls.push(params);
          const answered = typeof respond === "function" ? respond(params) : respond;
          const text = typeof answered === "string" ? answered : JSON.stringify(answered);
          if (params.stream === false) {
            return {
              id: "msg_test",
              model: params.model,
              stop_reason: "end_turn",
              usage: { input_tokens: 12, output_tokens: 8 },
              content: [{ type: "text", text }],
            };
          }
          return streamEvents(params.model, text);
        },
      },
    },
  };
  return { client, calls };
}

function adapterFor(respond) {
  const mocked = mockAnthropicClient(respond);
  return {
    calls: mocked.calls,
    adapter: createAnthropicChatWithClient(CONCIERGE_MODEL, mocked.client),
  };
}

test("chat: TanStack adapter returns the Pages JSON contract and drops unknown campus ids", async () => {
  const previous = process.env.ALLOWED_ORIGIN;
  const savedKey = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  process.env.ALLOWED_ORIGIN = PAGES_ORIGIN;
  const { adapter, calls } = adapterFor({
    reply: "Miami is a strong fit for nursing.",
    campusIds: ["miami", "not-a-campus"],
  });
  try {
    await withServer({ chatAdapter: adapter }, async (base) => {
      const res = await postChat(base, {
        origin: PAGES_ORIGIN,
        body: chatBody("Quiero enfermería en Miami"),
        headers: { "x-real-ip": "203.0.113.20" },
      });
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type") ?? "", /application\/json/);
      assert.deepEqual(await res.json(), {
        reply: "Miami is a strong fit for nursing.",
        campusIds: ["miami"],
      });
      assert.equal(calls.length, 1);
      const params = calls[0];
      assert.equal(params.model, "claude-opus-4-8");
      assert.equal(params.max_tokens, 1024);
      assert.equal(params.output_config?.format?.type, "json_schema");
      const wire = JSON.stringify(params);
      assert.match(wire, /Keiser University admissions concierge/);
      assert.match(wire, /miami \| Keiser University Miami \(Miami\) \| Florida \| programs: Nursing, AS/);
      assert.match(wire, /Quiero enfermería en Miami/);
      assert.equal(wire.includes("sk-ant-client-supplied"), false);
      assert.equal(wire.includes("ANTHROPIC_API_KEY"), false);
    });
  } finally {
    if (previous === undefined) delete process.env.ALLOWED_ORIGIN;
    else process.env.ALLOWED_ORIGIN = previous;
    if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = savedKey;
  }
});

test("chat: non-JSON model text still returns reply text and an empty campus list", async () => {
  const previous = process.env.ALLOWED_ORIGIN;
  process.env.ALLOWED_ORIGIN = "*";
  const { adapter, calls } = adapterFor("Look at the Florida campuses.");
  try {
    await withServer({ chatAdapter: adapter }, async (base) => {
      const res = await postChat(base, { origin: PAGES_ORIGIN, body: chatBody() });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {
        reply: "Look at the Florida campuses.",
        campusIds: [],
      });
      assert.equal(calls.length, 1);
    });
  } finally {
    if (previous === undefined) delete process.env.ALLOWED_ORIGIN;
    else process.env.ALLOWED_ORIGIN = previous;
  }
});

test("chat: auth and rate limit still reject before the Anthropic call", async () => {
  const previous = process.env.ALLOWED_ORIGIN;
  process.env.ALLOWED_ORIGIN = PAGES_ORIGIN;
  const { adapter, calls } = adapterFor({
    reply: "Should not be called for rejected requests.",
    campusIds: ["miami"],
  });
  try {
    await withServer({ chatAdapter: adapter, chatIpLimit: 1 }, async (base) => {
      const forbidden = await postChat(base, {
        origin: "https://evil.example",
        body: chatBody(),
      });
      assert.equal(forbidden.status, 403);
      assert.equal((await forbidden.json()).error, "origin_not_allowed");

      const missing = await postChat(base, { body: chatBody() });
      assert.equal(missing.status, 401);
      assert.equal((await missing.json()).error, "unauthorized");
      assert.equal(calls.length, 0);

      const headers = { "x-real-ip": "203.0.113.21" };
      const allowed = await postChat(base, { origin: PAGES_ORIGIN, body: chatBody(), headers });
      assert.equal(allowed.status, 200);
      assert.equal(calls.length, 1);

      const limited = await postChat(base, { origin: PAGES_ORIGIN, body: chatBody(), headers });
      assert.equal(limited.status, 429);
      assert.match((await limited.json()).error, /Too many requests/);
      assert.equal(calls.length, 1);
    });
  } finally {
    if (previous === undefined) delete process.env.ALLOWED_ORIGIN;
    else process.env.ALLOWED_ORIGIN = previous;
  }
});

test("chat: a missing server API key is 500 and a client-supplied key is ignored", async () => {
  const previous = process.env.ALLOWED_ORIGIN;
  const savedKey = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  process.env.ALLOWED_ORIGIN = "*";
  try {
    assert.throws(() => createConciergeAdapter(), /ANTHROPIC_API_KEY is not set/);
    await withServer({}, async (base) => {
      const res = await postChat(base, { origin: PAGES_ORIGIN, body: chatBody() });
      assert.equal(res.status, 500);
      assert.deepEqual(await res.json(), { error: "concierge_unavailable" });
    });
  } finally {
    if (previous === undefined) delete process.env.ALLOWED_ORIGIN;
    else process.env.ALLOWED_ORIGIN = previous;
    if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = savedKey;
  }
});
