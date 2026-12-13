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
  const intent = { idempotencyKey: "request-key-123456", broker: "upstox", order: { symbol: "TEST", qty: 1 } };
  const id = await adapter.createOrderIntent(intent);
  assert.equal(typeof id, "string");
  await assert.rejects(adapter.createOrderIntent(intent), DuplicateOrderIntentError);
  assert.equal(await adapter.updateOrderIntent(id, "reconciliation_required", { success: false }), true);
});

test("PostgreSQL adapter refuses operations before initialization", async () => {
  const adapter = new PostgresTradeAdapter({ pool: { query: async () => ({ rowCount: 0, rows: [] }) } });
  await assert.rejects(adapter.getPortfolio(), /not initialized/);
});
