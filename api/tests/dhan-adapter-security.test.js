import test from "node:test";
import assert from "node:assert/strict";
import { DhanAdapter } from "../dhan-adapter.js";

const ENV_KEYS = [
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

async function withFetch(callback) {
  const previous = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    return new Response(JSON.stringify({ orderId: "12345" }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  };
  try {
    return await callback(calls);
  } finally {
    globalThis.fetch = previous;
  }
}

const liveFlags = {
  TRADE_EXECUTION_ENABLED: "true",
  TRADE_EXECUTION_MODE: "live",
  TRADEMIND_ENABLE_LIVE_TRADING: "true",
  TRADEMIND_LIVE_TRADING_ACK: "I_UNDERSTAND_LIVE_ORDERS"
};

test("Dhan adapter forces sandbox when explicit live gates are absent", async () => {
  await withEnv({}, async () => {
    const adapter = new DhanAdapter("client", "broker-secret", false);
    assert.equal(adapter.isSandbox, true);
    assert.equal(adapter.config.baseUrl, "https://sandbox.dhan.co");
    await withFetch(async (calls) => {
      await adapter.placeOrder({ securityId: "2885", quantity: 1, side: "BUY", orderType: "LIMIT", price: 100 });
      assert.equal(calls[0].url, "https://sandbox.dhan.co/v2/orders");
    });
  });
});

test("Dhan adapter refuses live submission without a trusted durable risk service", async () => {
  await withEnv(liveFlags, async () => {
    const adapter = new DhanAdapter("client", "broker-secret", false);
    assert.equal(adapter.isSandbox, false);
    await withFetch(async (calls) => {
      const result = await adapter.placeOrder({
        securityId: "2885", quantity: 1, side: "BUY", orderType: "LIMIT", price: 100
      });
      assert.equal(result.code, "DURABLE_RISK_REQUIRED");
      assert.equal(calls.length, 0);
    });
  });
});

test("Dhan adapter reserves durable capacity before live submission", async () => {
  await withEnv(liveFlags, async () => {
    let reserved = false;
    const adapter = new DhanAdapter("client", "broker-secret", false, {
      reserveRiskCapacity: async () => { reserved = true; return { id: "reservation-1" }; }
    });
    await withFetch(async (calls) => {
      const result = await adapter.placeOrder({
        securityId: "2885", quantity: 1, side: "BUY", orderType: "LIMIT", price: 100
      });
      assert.equal(reserved, true);
      assert.equal(calls[0].url, "https://api.dhan.co/v2/orders");
      assert.equal(result.orderId, "12345");
    });
  });
});

test("Dhan cancellation cannot use live endpoint after live gates are revoked", async () => {
  await withEnv(liveFlags, async () => {
    const adapter = new DhanAdapter("client", "broker-secret", false);
    delete process.env.TRADEMIND_LIVE_TRADING_ACK;
    await withFetch(async (calls) => {
      const result = await adapter.cancelOrder("12345");
      assert.equal(result.code, "LIVE_TRADING_DISABLED");
      assert.equal(calls.length, 0);
    });
  });
});

test("sandbox cancellation is local and does not contact Dhan", async () => {
  await withEnv({}, async () => {
    const adapter = new DhanAdapter("client", "broker-secret", false);
    await withFetch(async (calls) => {
      const result = await adapter.cancelOrder("12345");
      assert.equal(result.status, "SANDBOX_SIMULATED_CANCELLED");
      assert.equal(calls.length, 0);
    });
  });
});
