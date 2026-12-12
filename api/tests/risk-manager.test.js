import test from "node:test";
import assert from "node:assert/strict";
import { getRiskLimits, validateOrderRisk } from "../risk-manager.js";

test("risk limits use conservative defaults", () => {
  const limits = getRiskLimits({});
  assert.equal(limits.killSwitch, false);
  assert.equal(limits.maxOrderQuantity, 1);
  assert.equal(limits.maxOrderNotional, 5000);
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

test("live limit orders are bounded by configured notional", () => {
  const env = { MAX_ORDER_NOTIONAL: "5000", MAX_ORDER_QTY: "5" };
  assert.equal(validateOrderRisk({ quantity: 2, price: 2500, orderType: "LIMIT" }, { live: true, env }), null);
  assert.match(
    validateOrderRisk({ quantity: 2, price: 2500.01, orderType: "LIMIT" }, { live: true, env }),
    /notional exceeds/
  );
});

test("invalid notional configuration falls back to conservative default", () => {
  const env = { MAX_ORDER_NOTIONAL: "-1", MAX_ORDER_QTY: "5" };
  assert.equal(getRiskLimits(env).maxOrderNotional, 5000);
  assert.match(
    validateOrderRisk({ quantity: 2, price: 3000, orderType: "LIMIT" }, { live: true, env }),
    /notional exceeds/
  );
});
