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
