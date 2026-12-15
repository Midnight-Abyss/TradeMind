import test from "node:test";
import assert from "node:assert/strict";
import app from "../server.js";

const ENV_KEYS = [
  "TRADEMIND_API_TOKEN",
  "TRADE_EXECUTION_ENABLED",
  "TRADE_EXECUTION_MODE",
  "TRADEMIND_ENABLE_LIVE_TRADING",
  "TRADEMIND_LIVE_TRADING_ACK",
  "TRADE_KILL_SWITCH",
  "MAX_ORDER_NOTIONAL",
  "MAX_ORDER_QTY"
];

async function withEnv(values, callback) {
  const previous = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) {
    if (Object.hasOwn(values, key)) process.env[key] = values[key];
    else delete process.env[key];
  }
  try {
    return await callback();
  } finally {
    for (const key of ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

const request = (body = {}, authorization = "") => app.request("/api/trade/execute", {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    ...(authorization ? { Authorization: authorization } : {})
  },
  body: JSON.stringify(body)
});

test("trade endpoint fails closed when API authentication is not configured", async () => {
  await withEnv({}, async () => {
    const response = await request({});
    assert.equal(response.status, 503);
  });
});

test("trade endpoint rejects invalid bearer tokens", async () => {
  await withEnv({ TRADEMIND_API_TOKEN: "test-secret" }, async () => {
    const response = await request({}, "Bearer wrong-token");
    assert.equal(response.status, 401);
  });
});

test("live execution remains disabled without explicit mode and enable flag", async () => {
  await withEnv({ TRADEMIND_API_TOKEN: "test-secret" }, async () => {
    const response = await request({}, "Bearer test-secret");
    assert.equal(response.status, 403);
  });
});

test("generic execution route refuses the unqualified Dhan adapter", async () => {
  await withEnv({
    TRADEMIND_API_TOKEN: "test-secret",
    TRADE_EXECUTION_ENABLED: "true",
    TRADE_EXECUTION_MODE: "live",
    TRADEMIND_ENABLE_LIVE_TRADING: "true",
    TRADEMIND_LIVE_TRADING_ACK: "I_UNDERSTAND_LIVE_ORDERS"
  }, async () => {
    const response = await request({ broker: "dhan" }, "Bearer test-secret");
    assert.equal(response.status, 400);
  });
});

test("order quantity is validated before any broker request", async () => {
  await withEnv({
    TRADEMIND_API_TOKEN: "test-secret",
    TRADE_EXECUTION_ENABLED: "true",
    TRADE_EXECUTION_MODE: "live",
    TRADEMIND_ENABLE_LIVE_TRADING: "true",
    TRADEMIND_LIVE_TRADING_ACK: "I_UNDERSTAND_LIVE_ORDERS",
    MAX_ORDER_QTY: "5"
  }, async () => {
    const response = await request({
      broker: "upstox",
      symbol: "INFY",
      action: "BUY",
      qty: 0,
      orderType: "MARKET"
    }, "Bearer test-secret");
    assert.equal(response.status, 400);
  });
});

test("invalid quantity configuration falls back to a one-unit cap", async () => {
  await withEnv({
    TRADEMIND_API_TOKEN: "test-secret",
    TRADE_EXECUTION_ENABLED: "true",
    TRADE_EXECUTION_MODE: "live",
    TRADEMIND_ENABLE_LIVE_TRADING: "true",
    TRADEMIND_LIVE_TRADING_ACK: "I_UNDERSTAND_LIVE_ORDERS",
    MAX_ORDER_QTY: "not-a-number"
  }, async () => {
    const response = await request({
      broker: "upstox",
      symbol: "INFY",
      action: "BUY",
      qty: 2,
      orderType: "MARKET"
    }, "Bearer test-secret");
    assert.equal(response.status, 400);
  });
});

test("CORS does not reflect an unapproved origin", async () => {
  await withEnv({}, async () => {
    const response = await app.request("/api/trade/execute", {
      method: "POST",
      headers: { Origin: "https://attacker.invalid", "Content-Type": "application/json" },
      body: "{}"
    });
    assert.equal(response.headers.get("access-control-allow-origin"), null);
  });
});


test("live execution requires the explicit acknowledgement in addition to mode flags", async () => {
  await withEnv({
    TRADEMIND_API_TOKEN: "test-secret",
    TRADE_EXECUTION_ENABLED: "true",
    TRADE_EXECUTION_MODE: "live",
    TRADEMIND_ENABLE_LIVE_TRADING: "true"
  }, async () => {
    const response = await request({
      broker: "upstox",
      symbol: "INFY",
      action: "BUY",
      qty: 1,
      orderType: "MARKET"
    }, "Bearer test-secret");
    assert.equal(response.status, 403);
  });
});


test("generic Upstox/Shoonya route never submits without broker-specific adapter and reconciliation", async () => {
  await withEnv({
    TRADEMIND_API_TOKEN: "test-secret",
    TRADE_EXECUTION_ENABLED: "true",
    TRADE_EXECUTION_MODE: "live",
    TRADEMIND_ENABLE_LIVE_TRADING: "true",
    TRADEMIND_LIVE_TRADING_ACK: "I_UNDERSTAND_LIVE_ORDERS",
    MAX_ORDER_QTY: "1",
    MAX_ORDER_NOTIONAL: "5000"
  }, async () => {
    const originalFetch = globalThis.fetch;
    let outboundRequests = 0;
    globalThis.fetch = async () => {
      outboundRequests += 1;
      throw new Error("Unexpected broker network request");
    };
    try {
      const response = await app.request("/api/trade/execute", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer test-secret",
          "Idempotency-Key": "rowan-test-key-0001"
        },
        body: JSON.stringify({
          broker: "upstox",
          symbol: "INFY",
          action: "BUY",
          qty: 1,
          orderType: "LIMIT",
          price: 100
        })
      });
      const payload = await response.json();
      assert.equal(response.status, 503);
      assert.equal(payload.executionSubmitted, false);
      assert.match(payload.error, /Broker-specific execution and reconciliation/);
      assert.equal(outboundRequests, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});


test("chat endpoint rejects malformed JSON without invoking market providers", async () => {
  await withEnv({}, async () => {
    const response = await app.request("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{"
    });
    assert.equal(response.status, 400);
  });
});

test("chat endpoint validates message type and length", async () => {
  await withEnv({}, async () => {
    const wrongType = await app.request("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: 42 })
    });
    assert.equal(wrongType.status, 400);

    const tooLong = await app.request("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "x".repeat(4001) })
    });
    assert.equal(tooLong.status, 400);
  });
});

test("chat endpoint enforces a streaming request-body limit", async () => {
  await withEnv({}, async () => {
    const response = await app.request("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "hello", padding: "x".repeat(65 * 1024) })
    });
    assert.equal(response.status, 413);
  });
});

test("authenticated trade endpoint enforces a streaming request-body limit", async () => {
  await withEnv({
    TRADEMIND_API_TOKEN: "test-secret",
    TRADE_EXECUTION_ENABLED: "true",
    TRADE_EXECUTION_MODE: "live",
    TRADEMIND_ENABLE_LIVE_TRADING: "true",
    TRADEMIND_LIVE_TRADING_ACK: "I_UNDERSTAND_LIVE_ORDERS"
  }, async () => {
    const response = await app.request("/api/trade/execute", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-secret"
      },
      body: JSON.stringify({ padding: "x".repeat(17 * 1024) })
    });
    assert.equal(response.status, 413);
  });
});
