import test from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { DuplicateOrderIntentError, PostgresTradeAdapter } from "../postgres-storage.js";

const databaseUrl = process.env.DATABASE_URL;
const skip = databaseUrl ? false : "DATABASE_URL is not set";

test("real PostgreSQL: durable order intent lifecycle rejects duplicate idempotency keys", { skip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2, connectionTimeoutMillis: 5000 });
  try {
    const adapter = new PostgresTradeAdapter({ pool });
    await adapter.init();
    const idempotencyKey = `integration-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const intent = {
      idempotencyKey,
      broker: "upstox",
      order: { symbol: "TEST", action: "BUY", qty: 1, orderType: "MARKET", price: null }
    };
    const id = await adapter.createOrderIntent(intent);
    assert.equal(typeof id, "string");
    await assert.rejects(adapter.createOrderIntent(intent), DuplicateOrderIntentError);
    const removed = await pool.query("DELETE FROM trade_order_intents WHERE id = $1", [id]);
    assert.equal(removed.rowCount, 1);
  } finally {
    await pool.end();
  }
});
