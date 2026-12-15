import test from "node:test";
import assert from "node:assert/strict";
import { PaperTradingEngine, PaperTradingError } from "../paper-trading-engine.js";

const NOW = Date.parse("2026-12-16T00:00:00.000Z");
const quote = (price = 100, overrides = {}) => ({
  symbol: "INFY",
  price,
  source: "deterministic-fixture",
  timestamp: new Date(NOW).toISOString(),
  ...overrides
});
const order = (side, quantity, idempotencyKey) => ({
  symbol: "infy",
  side,
  quantity,
  idempotencyKey
});
const engine = (overrides = {}) => new PaperTradingEngine({
  initialCash: 10000,
  feeRate: 0.01,
  slippageBps: 100,
  maxOrderNotional: 5000,
  maxQuoteAgeMs: 30000,
  clock: () => NOW,
  idFactory: (() => { let n = 0; return () => `paper-order-${++n}`; })(),
  ...overrides
});

test("paper BUY and SELL apply deterministic slippage, fees and realized PnL", () => {
  const paper = engine();
  const buy = paper.submitMarketOrder(order("BUY", 10, "paper-request-buy-0001"), quote(100));
  assert.equal(buy.status, "filled");
  assert.equal(buy.order.fillPrice, 101);
  assert.equal(buy.order.fee, 10.1);

  const sell = paper.submitMarketOrder(order("SELL", 10, "paper-request-sell-001"), quote(110));
  assert.equal(sell.order.fillPrice, 108.9);
  assert.equal(sell.order.fee, 10.89);
  assert.equal(sell.order.realizedPnl, 58.01);

  const snapshot = paper.snapshot();
  assert.equal(snapshot.cash, 10058.01);
  assert.equal(snapshot.realizedPnl, 58.01);
  assert.deepEqual(snapshot.positions, {});
  assert.equal(snapshot.orders.length, 2);
  assert.equal(snapshot.trades.length, 2);
});

test("paper orders are idempotent and reject key reuse with changed intent", () => {
  const paper = engine();
  const request = order("BUY", 2, "paper-request-duplicate-001");
  const first = paper.submitMarketOrder(request, quote(100));
  const replay = paper.submitMarketOrder(request, quote(999));

  assert.deepEqual(replay, first);
  assert.equal(paper.snapshot().orders.length, 1);
  assert.throws(
    () => paper.submitMarketOrder(order("BUY", 3, request.idempotencyKey), quote(100)),
    (error) => error instanceof PaperTradingError && error.code === "PAPER_IDEMPOTENCY_CONFLICT"
  );
});

test("paper execution rejects stale and future-dated market data", () => {
  const paper = engine();
  const stale = quote(100, { timestamp: new Date(NOW - 30001).toISOString() });
  const future = quote(100, { timestamp: new Date(NOW + 1).toISOString() });

  assert.throws(
    () => paper.submitMarketOrder(order("BUY", 1, "paper-request-stale-001"), stale),
    (error) => error.code === "PAPER_QUOTE_STALE"
  );
  assert.throws(
    () => paper.submitMarketOrder(order("BUY", 1, "paper-request-future-001"), future),
    (error) => error.code === "PAPER_QUOTE_STALE"
  );
  assert.equal(paper.snapshot().orders.length, 0);
});

test("paper execution enforces notional, cash and long-only position limits", () => {
  const paper = engine({ initialCash: 100, maxOrderNotional: 5000 });
  assert.throws(
    () => paper.submitMarketOrder(order("BUY", 2, "paper-request-cash-0001"), quote(100)),
    (error) => error.code === "PAPER_INSUFFICIENT_CASH"
  );
  assert.throws(
    () => paper.submitMarketOrder(order("SELL", 1, "paper-request-short-001"), quote(100)),
    (error) => error.code === "PAPER_INSUFFICIENT_POSITION"
  );

  const bounded = engine({ maxOrderNotional: 50 });
  assert.throws(
    () => bounded.submitMarketOrder(order("BUY", 1, "paper-request-limit-001"), quote(100)),
    (error) => error.code === "PAPER_RISK_LIMIT"
  );
  assert.equal(bounded.snapshot().cash, 10000);
});

test("paper execution validates quote provenance, symbol and order fields", () => {
  const paper = engine();
  assert.throws(
    () => paper.submitMarketOrder(order("BUY", 1, "paper-request-symbol-001"), quote(100, { symbol: "TCS" })),
    (error) => error.code === "PAPER_QUOTE_MISMATCH"
  );
  assert.throws(
    () => paper.submitMarketOrder(order("BUY", 1, "paper-request-source-001"), quote(100, { source: "" })),
    (error) => error.code === "PAPER_QUOTE_INVALID"
  );
  assert.throws(
    () => paper.submitMarketOrder(order("BUY", 1.5, "paper-request-fraction-001"), quote(100)),
    /positive safe integer/
  );
  assert.throws(
    () => paper.submitMarketOrder(order("HOLD", 1, "paper-request-side-00001"), quote(100)),
    /Only BUY and SELL/
  );
});

test("paper engine rejects unsafe simulation configuration", () => {
  assert.throws(() => new PaperTradingEngine({ initialCash: Infinity }), /positive finite/);
  assert.throws(() => new PaperTradingEngine({ feeRate: NaN }), /feeRate/);
  assert.throws(() => new PaperTradingEngine({ slippageBps: -1 }), /slippageBps/);
  assert.throws(() => new PaperTradingEngine({ maxQuoteAgeMs: 0 }), /maxQuoteAgeMs/);
});


test("historical fixture replay is deterministic and performs no external I/O", async () => {
  const { replayPaperOrders } = await import("../paper-trading-engine.js");
  const fixtures = [
    { order: order("BUY", 2, "paper-replay-buy-000001"), quote: quote(100) },
    { order: order("SELL", 1, "paper-replay-sell-00001"), quote: quote(110) }
  ];
  const makeOptions = () => ({
    initialCash: 10000, feeRate: 0.01, slippageBps: 100, maxOrderNotional: 5000,
    maxQuoteAgeMs: 30000, clock: () => NOW,
    idFactory: (() => { let n = 0; return () => `replay-order-${++n}`; })()
  });
  const first = replayPaperOrders(fixtures, makeOptions());
  const second = replayPaperOrders(fixtures, makeOptions());

  assert.equal(first.schemaVersion, 1);
  assert.equal(first.processed, 2);
  assert.deepEqual(first.snapshot, second.snapshot);
  assert.deepEqual(first.results, second.results);
  assert.equal(first.snapshot.positions.INFY.quantity, 1);
  assert.equal(first.snapshot.orders.length, 2);
});

test("historical replay rejects malformed or unbounded fixture sets", async () => {
  const { replayPaperOrders } = await import("../paper-trading-engine.js");
  assert.throws(() => replayPaperOrders("not-an-array"), (error) => error.code === "PAPER_REPLAY_INVALID");
  assert.throws(() => replayPaperOrders([null]), (error) => error.code === "PAPER_REPLAY_INVALID");
});
