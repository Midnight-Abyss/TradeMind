import test from "node:test";
import assert from "node:assert/strict";
import { getRiskLimits, validateOrderRisk } from "../risk-manager.js";

test("risk limits use conservative defaults", () => {
  const limits = getRiskLimits({});
  assert.equal(limits.killSwitch, false);
  assert.equal(limits.maxOrderQuantity, 1);
  assert.equal(limits.maxOrderNotional, 5000);
  assert.equal(limits.liveExecutionEnabled, false);
});

test("kill switch blocks sandbox and live order creation", () => {
  const env = { TRADE_KILL_SWITCH: "true" };
  assert.match(validateOrderRisk({ quantity: 1 }, { env }), /kill switch/i);
  assert.match(validateOrderRisk({ quantity: 1, price: 10, orderType: "LIMIT" }, { live: true, env }), /kill switch/i);
});

test("quantity is capped for every execution mode", () => {
  const env = { MAX_ORDER_QTY: "2" };
  assert.equal(validateOrderRisk({ quantity: 2 }, { env }), null);
  assert.match(validateOrderRisk({ quantity: 3 }, { env }), /Quantity must be between 1 and 2/);
});

test("live execution rejects market orders without a bounded price", () => {
  assert.match(
    validateOrderRisk({ quantity: 1, orderType: "MARKET" }, { live: true }),
    /restricted to LIMIT/
  );
});

test("live LIMIT orders fail closed without all explicit operator flags", () => {
  assert.match(
    validateOrderRisk({ quantity: 1, price: 100, orderType: "LIMIT" }, { live: true }),
    /explicit mode, enablement and operator acknowledgement/
  );
});


test("live limit orders are bounded by configured notional", () => {
  const env = {
    MAX_ORDER_NOTIONAL: "5000",
    MAX_ORDER_QTY: "5",
    TRADE_EXECUTION_ENABLED: "true",
    TRADE_EXECUTION_MODE: "live",
    TRADEMIND_ENABLE_LIVE_TRADING: "true",
    TRADEMIND_LIVE_TRADING_ACK: "I_UNDERSTAND_LIVE_ORDERS"
  };
  assert.equal(validateOrderRisk({ quantity: 2, price: 2500, orderType: "LIMIT" }, { live: true, env }), null);
  assert.match(
    validateOrderRisk({ quantity: 2, price: 2500.01, orderType: "LIMIT" }, { live: true, env }),
    /notional exceeds/
  );
});

test("invalid notional configuration blocks live orders instead of raising the limit", () => {
  for (const value of ["-1", "NaN", "Infinity", "0", ""]) {
    const env = {
      MAX_ORDER_NOTIONAL: value,
      MAX_ORDER_QTY: "5",
      TRADE_EXECUTION_ENABLED: "true",
      TRADE_EXECUTION_MODE: "live",
      TRADEMIND_ENABLE_LIVE_TRADING: "true",
      TRADEMIND_LIVE_TRADING_ACK: "I_UNDERSTAND_LIVE_ORDERS"
    };
    assert.equal(getRiskLimits(env).maxOrderNotional, 0);
    assert.match(
      validateOrderRisk({ quantity: 1, price: 100, orderType: "LIMIT" }, { live: true, env }),
      /maximum order notional must be a positive finite value/
    );
  }
});


test("ExecutionEngine applies the shared kill switch before broker calls", async () => {
  const { ExecutionEngine } = await import("../broker.js");
  const previous = process.env.TRADE_KILL_SWITCH;
  process.env.TRADE_KILL_SWITCH = "true";
  const calls = [];
  try {
    const engine = new ExecutionEngine();
    const result = await engine.execute(
      { symbol: "TEST", action: "BUY", quantity: 1, price: 100, orderType: "LIMIT" },
      { placeOrder: async (order) => calls.push(order) },
      10000
    );
    assert.match(result.reason, /kill switch/i);
    assert.equal(calls.length, 0);
  } finally {
    if (previous === undefined) delete process.env.TRADE_KILL_SWITCH;
    else process.env.TRADE_KILL_SWITCH = previous;
  }
});

test("ExecutionEngine rejects oversized quantities without reaching the broker", async () => {
  const { ExecutionEngine } = await import("../broker.js");
  const previous = process.env.MAX_ORDER_QTY;
  process.env.MAX_ORDER_QTY = "1";
  const calls = [];
  try {
    const engine = new ExecutionEngine();
    const result = await engine.execute(
      { symbol: "TEST", action: "BUY", quantity: 2, price: 100, orderType: "LIMIT" },
      { placeOrder: async (order) => calls.push(order) },
      10000
    );
    assert.match(result.reason, /Quantity must be between/);
    assert.equal(calls.length, 0);
  } finally {
    if (previous === undefined) delete process.env.MAX_ORDER_QTY;
    else process.env.MAX_ORDER_QTY = previous;
  }
});

test("ExecutionEngine does not mutate the caller signal when sizing a position", async () => {
  const { ExecutionEngine } = await import("../broker.js");
  const previous = process.env.MAX_ORDER_QTY;
  process.env.MAX_ORDER_QTY = "100";
  try {
    const engine = new ExecutionEngine();
    const signal = { symbol: "TEST", action: "BUY", quantity: 100, price: 1, orderType: "LIMIT" };
    let submitted;
    const result = await engine.execute(
      signal,
      { adapter: { isSandbox: true }, placeOrder: async (order) => { submitted = order; return { orderId: "paper-1" }; } },
      1000
    );
    assert.equal(result.success, true);
    assert.equal(signal.quantity, 100);
    assert.equal(submitted.quantity, 20);
    assert.equal(engine.positions.get("TEST").quantity, 20);
  } finally {
    if (previous === undefined) delete process.env.MAX_ORDER_QTY;
    else process.env.MAX_ORDER_QTY = previous;
  }
});

test("ExecutionEngine rejects unbounded market orders on an explicitly live adapter", async () => {
  const { ExecutionEngine } = await import("../broker.js");
  const calls = [];
  const engine = new ExecutionEngine();
  const result = await engine.execute(
    { symbol: "TEST", action: "BUY", quantity: 1, price: 100, orderType: "MARKET" },
    { adapter: { isSandbox: false }, placeOrder: async (order) => calls.push(order) },
    10000
  );
  assert.match(result.reason, /restricted to LIMIT/i);
  assert.equal(calls.length, 0);
});

test("ExecutionEngine rejects invalid capital and price before broker calls", async () => {
  const { ExecutionEngine } = await import("../broker.js");
  const calls = [];
  const engine = new ExecutionEngine();
  const broker = { placeOrder: async (order) => calls.push(order) };
  const badCapital = await engine.execute(
    { symbol: "TEST", action: "BUY", quantity: 1, price: 10, orderType: "LIMIT" }, broker, 0
  );
  const badPrice = await engine.execute(
    { symbol: "TEST", action: "BUY", quantity: 1, price: 0, orderType: "LIMIT" }, broker, 1000
  );
  assert.match(badCapital.reason, /capital/i);
  assert.match(badPrice.reason, /price/i);
  assert.equal(calls.length, 0);
});


test("ExecutionEngine treats an unclassified broker as live and blocks market orders", async () => {
  const { ExecutionEngine } = await import("../broker.js");
  const calls = [];
  const engine = new ExecutionEngine();
  const result = await engine.execute(
    { symbol: "TEST", action: "BUY", quantity: 1, price: 100, orderType: "MARKET" },
    { placeOrder: async (order) => calls.push(order) },
    10000
  );
  assert.match(result.reason, /restricted to LIMIT/i);
  assert.equal(calls.length, 0);
});

test("ExecutionEngine does not record broker-rejected orders as positions", async () => {
  const { ExecutionEngine } = await import("../broker.js");
  const engine = new ExecutionEngine();
  const result = await engine.execute(
    { symbol: "TEST", action: "BUY", quantity: 1, price: 100, orderType: "LIMIT" },
    { adapter: { isSandbox: true }, placeOrder: async () => ({ error: "RISK_REJECTED", code: "RISK_REJECTED" }) },
    10000
  );
  assert.equal(result.rejected, true);
  assert.match(result.reason, /RISK_REJECTED/);
  assert.equal(engine.positions.has("TEST"), false);
});


test("non-finite and non-positive prices are rejected in every execution mode", () => {
  for (const price of [0, -1, NaN, Infinity, -Infinity]) {
    assert.match(validateOrderRisk({ quantity: 1, price, orderType: "LIMIT" }), /positive finite number/);
    assert.match(validateOrderRisk({ quantity: 1, price, orderType: "LIMIT" }, { live: true }), /positive finite number/);
  }
  assert.equal(validateOrderRisk({ quantity: 1, price: 10, orderType: "LIMIT" }), null);
});


test("ExecutionEngine blocks every live adapter even when all operator flags are enabled", async () => {
  const { ExecutionEngine } = await import("../broker.js");
  const names = [
    "TRADE_EXECUTION_ENABLED",
    "TRADE_EXECUTION_MODE",
    "TRADEMIND_ENABLE_LIVE_TRADING",
    "TRADEMIND_LIVE_TRADING_ACK"
  ];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  Object.assign(process.env, {
    TRADE_EXECUTION_ENABLED: "true",
    TRADE_EXECUTION_MODE: "live",
    TRADEMIND_ENABLE_LIVE_TRADING: "true",
    TRADEMIND_LIVE_TRADING_ACK: "I_UNDERSTAND_LIVE_ORDERS"
  });
  const calls = [];
  try {
    const engine = new ExecutionEngine();
    const result = await engine.execute(
      { symbol: "TEST", action: "BUY", quantity: 1, price: 100, orderType: "LIMIT" },
      { adapter: { isSandbox: false }, placeOrder: async (order) => calls.push(order) },
      10000
    );
    assert.equal(result.rejected, true);
    assert.equal(result.code, "LIVE_EXECUTION_NOT_RELEASED");
    assert.match(result.reason, /exposure reservations and crash-safe broker reconciliation/);
    assert.equal(calls.length, 0);
  } finally {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
});
