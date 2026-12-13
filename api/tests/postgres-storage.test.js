import test from "node:test";
import assert from "node:assert/strict";
import { DuplicateOrderIntentError, PostgresTradeAdapter } from "../postgres-storage.js";

test("PostgreSQL adapter creates durable order intents with unique idempotency keys", async () => {
  const keys = new Set();
  const pool = {
    async query(sql, params = []) {
      if (sql.includes("INSERT INTO trade_order_intents")) {
        if (keys.has(params[1])) return { rowCount: 0, rows: [] };
        keys.add(params[1]);
        return { rowCount: 1, rows: [{ id: params[0] }] };
      }
      if (sql.includes("UPDATE trade_order_intents")) return { rowCount: 1, rows: [] };
      return { rowCount: 0, rows: [] };
    }
  };
  const adapter = new PostgresTradeAdapter({ pool });
  await adapter.init();
  const intent = { idempotencyKey: "request-key-123456", broker: "upstox", order: { symbol: "TEST", action: "BUY", qty: 1, orderType: "MARKET", price: null } };
  const id = await adapter.createOrderIntent(intent);
  assert.equal(typeof id, "string");
  await assert.rejects(adapter.createOrderIntent(intent), DuplicateOrderIntentError);
  assert.equal(await adapter.updateOrderIntent(id, "reconciliation_required", { success: false }), true);
});

test("PostgreSQL adapter refuses operations before initialization", async () => {
  const adapter = new PostgresTradeAdapter({ pool: { query: async () => ({ rowCount: 0, rows: [] }) } });
  await assert.rejects(adapter.getPortfolio(), /not initialized/);
});


test("PostgreSQL adapter permits explicit reconciliation of ambiguous order intents", async () => {
  const statements = [];
  const pool = {
    async query(sql, params = []) {
      statements.push({ sql, params });
      if (sql.includes("UPDATE trade_order_intents")) return { rowCount: 1, rows: [] };
      if (sql.includes("SELECT id, idempotency_key")) {
        return { rowCount: 1, rows: [{ id: params[0], status: "reconciliation_required" }] };
      }
      return { rowCount: 0, rows: [] };
    }
  };
  const adapter = new PostgresTradeAdapter({ pool });
  await adapter.init();
  await assert.rejects(
    adapter.resolveOrderIntent("intent-1", "created", { brokerOrderId: "b-1" }),
    /accepted or rejected/
  );
  await assert.rejects(
    adapter.resolveOrderIntent("intent-1", "accepted", null),
    /Broker reconciliation evidence/
  );
  await assert.rejects(
    adapter.resolveOrderIntent("intent-1", "accepted", {}),
    /supported broker/
  );
  assert.equal(await adapter.resolveOrderIntent(
    "intent-1", "accepted", {
      broker: "upstox",
      brokerOrderId: "b-1",
      observedStatus: "accepted",
      observedAt: "2026-12-13T12:00:00.000Z",
      source: "broker-api",
      symbol: "TEST",
      quantity: 1,
      side: "BUY"
    }
  ), true);
  assert.match(statements.at(-1).sql, /status IN \('created', 'reconciliation_required'\)/);
  assert.match(statements.at(-1).sql, /order_data->>'symbol'/);
  assert.match(statements.at(-1).sql, /order_data->>'action'/);
  assert.equal(statements.at(-1).params[1], "accepted");
  assert.equal(statements.at(-1).params[3], "upstox");
  assert.deepEqual(statements.at(-1).params.slice(4), ["TEST", 1, "BUY"]);
});

test("PostgreSQL reconciliation rejects incomplete or mismatched provider evidence", async () => {
  const pool = {
    async query(sql, params = []) {
      if (sql.includes("UPDATE trade_order_intents")) {
        return {
          rowCount: params[3] === "upstox" && params[4] === "TEST" &&
            params[5] === 1 && params[6] === "BUY" ? 1 : 0,
          rows: []
        };
      }
      return { rowCount: 0, rows: [] };
    }
  };
  const adapter = new PostgresTradeAdapter({ pool });
  await adapter.init();
  const base = {
    broker: "upstox",
    brokerOrderId: "broker-order-1",
    observedStatus: "accepted",
    observedAt: "2026-12-13T12:00:00.000Z",
    source: "broker-api",
    symbol: "TEST",
    quantity: 1,
    side: "BUY"
  };
  await assert.rejects(
    adapter.resolveOrderIntent("intent-1", "accepted", { ...base, broker: "shoonya" }),
    /broker mismatch/
  );
  for (const invalid of [
    { ...base, brokerOrderId: "" },
    { ...base, observedStatus: "rejected" },
    { ...base, observedAt: "not-a-date" },
    { ...base, source: "operator-assertion" }
  ]) {
    await assert.rejects(
      adapter.resolveOrderIntent("intent-1", "accepted", invalid),
      TypeError
    );
  }

  for (const mismatch of [
    { ...base, symbol: "OTHER" },
    { ...base, quantity: 2 },
    { ...base, side: "SELL" }
  ]) {
    await assert.rejects(
      adapter.resolveOrderIntent("intent-1", "accepted", mismatch),
      /already resolved/
    );
  }
});



test("PostgreSQL adapter rejects malformed order intents before persistence", async () => {
  const pool = {
    async query(sql) {
      if (sql.includes("CREATE TABLE")) return { rowCount: 0, rows: [] };
      throw new Error("invalid intent reached database");
    }
  };
  const adapter = new PostgresTradeAdapter({ pool });
  await adapter.init();
  const valid = {
    idempotencyKey: "request-key-123456",
    broker: "upstox",
    order: { symbol: "TEST", action: "BUY", qty: 1, orderType: "MARKET", price: null }
  };
  const invalid = [
    null,
    { ...valid, idempotencyKey: "short" },
    { ...valid, broker: "unknown" },
    { ...valid, order: { ...valid.order, symbol: "bad symbol" } },
    { ...valid, order: { ...valid.order, action: "HOLD" } },
    { ...valid, order: { ...valid.order, qty: true } },
    { ...valid, order: { ...valid.order, qty: 101 } },
    { ...valid, order: { ...valid.order, orderType: "STOP" } },
    { ...valid, order: { ...valid.order, orderType: "LIMIT", price: Infinity } },
    { ...valid, order: { ...valid.order, orderType: "MARKET", price: 100 } }
  ];
  for (const intent of invalid) {
    await assert.rejects(adapter.createOrderIntent(intent), TypeError);
  }
});
