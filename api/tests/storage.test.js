import test from "node:test";
import assert from "node:assert/strict";
import { StorageUnavailableError, TradeStorage } from "../storage.js";

test("unconfigured storage does not fabricate a portfolio or report persistence success", async () => {
  const storage = new TradeStorage();
  assert.equal(await storage.init(), false);
  await assert.rejects(storage.getPortfolio(), StorageUnavailableError);
  await assert.rejects(storage.logTrade({ symbol: "TEST" }), StorageUnavailableError);
  await assert.rejects(storage.savePortfolio({ cash: 1000 }), StorageUnavailableError);
  await assert.rejects(storage.logSignal({ symbol: "TEST" }), StorageUnavailableError);
  await assert.rejects(storage.getPerformance(), StorageUnavailableError);
});

test("configured adapter is initialized and receives storage operations", async () => {
  const calls = [];
  const adapter = {
    async init() { calls.push("init"); },
    async logTrade(trade) { calls.push(["trade", trade]); return "trade-1"; },
    async savePortfolio(portfolio) { calls.push(["portfolio", portfolio]); },
    async getPortfolio() { return { cash: 0, positions: [] }; },
    async logSignal(signal) { calls.push(["signal", signal]); },
    async getPerformance(days) { return { days, totalTrades: 0 }; },
    async createOrderIntent(intent) { calls.push(["intent", intent]); return "intent-1"; },
    async updateOrderIntent(id, status, response) { calls.push(["intent-status", id, status, response]); }
  };
  const storage = new TradeStorage(adapter);
  assert.equal(await storage.init(), true);
  assert.equal(await storage.logTrade({ symbol: "TEST" }), "trade-1");
  assert.deepEqual(await storage.getPortfolio(), { cash: 0, positions: [] });
  assert.deepEqual(await storage.getPerformance(7), { days: 7, totalTrades: 0 });
  assert.equal(await storage.createOrderIntent({ idempotencyKey: "request-key-123456" }), "intent-1");
  await storage.updateOrderIntent("intent-1", "reconciliation_required", { reason: "broker state pending" });
  assert.equal(calls[0], "init");
});

test("storage validates portfolio, trade, signal and performance inputs", async () => {
  const adapter = {
    async init() {},
    async logTrade() {},
    async savePortfolio() {},
    async getPortfolio() { return {}; },
    async logSignal() {},
    async getPerformance() { return {}; }
  };
  const storage = new TradeStorage(adapter);
  await storage.init();
  await assert.rejects(storage.logTrade([]), TypeError);
  await assert.rejects(storage.savePortfolio(null), TypeError);
  await assert.rejects(storage.logSignal("signal"), TypeError);
  await assert.rejects(storage.getPerformance(0), RangeError);
  await assert.rejects(storage.getPerformance(3651), RangeError);
});


test("order intents require a safe idempotency key and guarded nonterminal update state", async () => {
  const adapter = {
    async init() {},
    async createOrderIntent(intent) { return intent.idempotencyKey; },
    async updateOrderIntent() {}
  };
  const storage = new TradeStorage(adapter);
  await storage.init();
  await assert.rejects(storage.createOrderIntent({ idempotencyKey: "short" }), TypeError);
  await assert.rejects(storage.updateOrderIntent("intent-1", "pending"), TypeError);
  await assert.rejects(storage.updateOrderIntent("intent-1", "accepted", { arbitrary: true }), /Only reconciliation_required/);
  await assert.rejects(storage.updateOrderIntent("intent-1", "rejected", { arbitrary: true }), /Only reconciliation_required/);
});
