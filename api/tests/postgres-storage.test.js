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
        return { rowCount: 1, rows: [{
          id: params[0], status: "reconciliation_required", broker: "upstox",
          order_data: { symbol: "TEST", action: "BUY", qty: 1, orderType: "LIMIT", price: 100 }
        }] };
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
    /Authoritative broker reconciliation evidence/
  );
  await assert.rejects(
    adapter.resolveOrderIntent("intent-1", "accepted", {}),
    /Authoritative broker reconciliation evidence/
  );
  const evidence = {
    broker: "upstox",
    brokerOrderId: "b-1",
    symbol: "TEST",
    quantity: 1,
    side: "BUY",
    observedStatus: "accepted",
    observedAt: "2026-12-14T10:00:00Z",
    source: "broker-api"
  };
  assert.equal(await adapter.resolveOrderIntent("intent-1", "accepted", evidence), true);
  assert.match(statements.at(-1).sql, /status IN \('created', 'reconciliation_required'\)/);
  assert.equal(statements.at(-1).params[1], "accepted");
});



test("PostgreSQL adapter rejects broker evidence that does not bind to the persisted intent", async () => {
  const pool = {
    async query(sql, params = []) {
      if (sql.includes("CREATE TABLE")) return { rowCount: 0, rows: [] };
      if (sql.includes("SELECT id, idempotency_key")) return {
        rowCount: 1,
        rows: [{
          id: params[0], status: "created", broker: "upstox",
          order_data: { symbol: "TEST", action: "BUY", qty: 2, orderType: "LIMIT", price: 50 }
        }]
      };
      if (sql.includes("UPDATE trade_order_intents")) return { rowCount: 1, rows: [] };
      return { rowCount: 0, rows: [] };
    }
  };
  const adapter = new PostgresTradeAdapter({ pool });
  await adapter.init();
  const base = {
    broker: "upstox", brokerOrderId: "broker-1", symbol: "TEST",
    quantity: 2, side: "BUY", observedStatus: "accepted",
    observedAt: "2026-12-14T10:00:00Z", source: "broker-api"
  };
  const invalid = [
    { ...base, broker: "shoonya" },
    { ...base, symbol: "OTHER" },
    { ...base, quantity: 1 },
    { ...base, side: "SELL" },
    { ...base, observedStatus: "rejected" },
    { ...base, source: "operator-note" },
    { ...base, observedAt: "2026-12-14T10:00:00" }
  ];
  for (const evidence of invalid) {
    await assert.rejects(
      adapter.resolveOrderIntent("intent-1", "accepted", evidence),
      /does not match the persisted order intent/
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
