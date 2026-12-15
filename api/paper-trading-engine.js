// Deterministic, offline paper execution. This module never contacts a broker or market-data provider.
import { randomUUID } from "node:crypto";

export class PaperTradingError extends Error {
  constructor(message, code = "PAPER_ORDER_INVALID") {
    super(message);
    this.name = "PaperTradingError";
    this.code = code;
  }
}

function finitePositive(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new PaperTradingError(`${name} must be a positive finite number`);
  }
}

const roundMoney = (value) => Math.round((value + Number.EPSILON) * 100) / 100;
const roundPrice = (value) => Math.round((value + Number.EPSILON) * 1e6) / 1e6;

export class PaperTradingEngine {
  constructor({
    initialCash = 100000,
    feeRate = 0.001,
    slippageBps = 5,
    maxOrderNotional = 10000,
    maxQuoteAgeMs = 30000,
    clock = () => Date.now(),
    idFactory = randomUUID
  } = {}) {
    finitePositive(initialCash, "initialCash");
    finitePositive(maxOrderNotional, "maxOrderNotional");
    if (typeof feeRate !== "number" || !Number.isFinite(feeRate) || feeRate < 0 || feeRate > 0.1) {
      throw new PaperTradingError("feeRate must be finite and between 0 and 0.1");
    }
    if (typeof slippageBps !== "number" || !Number.isFinite(slippageBps) || slippageBps < 0 || slippageBps > 1000) {
      throw new PaperTradingError("slippageBps must be finite and between 0 and 1000");
    }
    if (!Number.isSafeInteger(maxQuoteAgeMs) || maxQuoteAgeMs < 1 || maxQuoteAgeMs > 3600000) {
      throw new PaperTradingError("maxQuoteAgeMs must be between 1 and 3600000");
    }
    if (typeof clock !== "function" || typeof idFactory !== "function") {
      throw new PaperTradingError("clock and idFactory must be functions");
    }

    this.initialCash = roundMoney(initialCash);
    this.cash = this.initialCash;
    this.feeRate = feeRate;
    this.slippageBps = slippageBps;
    this.maxOrderNotional = maxOrderNotional;
    this.maxQuoteAgeMs = maxQuoteAgeMs;
    this.clock = clock;
    this.idFactory = idFactory;
    this.positions = new Map();
    this.orders = [];
    this.trades = [];
    this.idempotency = new Map();
    this.realizedPnl = 0;
  }

  _validateQuote(symbol, quote) {
    if (!quote || typeof quote !== "object" || Array.isArray(quote)) {
      throw new PaperTradingError("A market quote fixture is required", "PAPER_QUOTE_INVALID");
    }
    if (typeof quote.symbol !== "string" || quote.symbol.trim().toUpperCase() !== symbol) {
      throw new PaperTradingError("Quote symbol does not match the order", "PAPER_QUOTE_MISMATCH");
    }
    finitePositive(quote.price, "quote price");
    if (typeof quote.source !== "string" || !quote.source.trim()) {
      throw new PaperTradingError("Quote source provenance is required", "PAPER_QUOTE_INVALID");
    }
    if (
      typeof quote.timestamp !== "string"
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(quote.timestamp)
      || !Number.isFinite(Date.parse(quote.timestamp))
    ) {
      throw new PaperTradingError("Quote timestamp must be an ISO-8601 date-time with timezone", "PAPER_QUOTE_INVALID");
    }
    const observedAt = Date.parse(quote.timestamp);
    const age = this.clock() - observedAt;
    if (age < 0 || age > this.maxQuoteAgeMs) {
      throw new PaperTradingError("Quote is future-dated or stale", "PAPER_QUOTE_STALE");
    }
  }

  submitMarketOrder(order, quote) {
    if (!order || typeof order !== "object" || Array.isArray(order)) {
      throw new PaperTradingError("Order must be an object");
    }
    const symbol = typeof order.symbol === "string" ? order.symbol.trim().toUpperCase() : "";
    const side = typeof order.side === "string" ? order.side.trim().toUpperCase() : "";
    const { quantity, idempotencyKey } = order;
    if (!/^[A-Z0-9][A-Z0-9._-]{0,23}$/.test(symbol)) {
      throw new PaperTradingError("A valid symbol is required");
    }
    if (!["BUY", "SELL"].includes(side)) {
      throw new PaperTradingError("Only BUY and SELL paper orders are supported");
    }
    if (order.orderType !== undefined && String(order.orderType).toUpperCase() !== "MARKET") {
      throw new PaperTradingError("Only MARKET paper orders are implemented");
    }
    if (!Number.isSafeInteger(quantity) || quantity < 1) {
      throw new PaperTradingError("Quantity must be a positive safe integer");
    }
    if (typeof idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{16,128}$/.test(idempotencyKey)) {
      throw new PaperTradingError("A bounded idempotency key is required");
    }

    const request = { symbol, side, quantity };
    const prior = this.idempotency.get(idempotencyKey);
    if (prior) {
      if (prior.request.symbol !== symbol || prior.request.side !== side || prior.request.quantity !== quantity) {
        throw new PaperTradingError("Idempotency key was reused for a different paper order", "PAPER_IDEMPOTENCY_CONFLICT");
      }
      return structuredClone(prior.result);
    }

    this._validateQuote(symbol, quote);
    const referenceNotional = roundMoney(quote.price * quantity);
    if (!Number.isFinite(referenceNotional) || referenceNotional > this.maxOrderNotional) {
      throw new PaperTradingError("Order exceeds the configured paper notional ceiling", "PAPER_RISK_LIMIT");
    }

    const existing = this.positions.get(symbol);
    if (side === "SELL" && (!existing || existing.quantity < quantity)) {
      throw new PaperTradingError("Paper account cannot sell more units than it holds", "PAPER_INSUFFICIENT_POSITION");
    }

    const slippage = this.slippageBps / 10000;
    const fillPrice = roundPrice(quote.price * (side === "BUY" ? 1 + slippage : 1 - slippage));
    const notional = roundMoney(fillPrice * quantity);
    const fee = roundMoney(notional * this.feeRate);
    if (![fillPrice, notional, fee].every(Number.isFinite)) {
      throw new PaperTradingError("Calculated fill is not finite", "PAPER_NUMERIC_ERROR");
    }
    if (notional > this.maxOrderNotional) {
      throw new PaperTradingError("Slippage-adjusted fill exceeds the paper notional ceiling", "PAPER_RISK_LIMIT");
    }
    if (side === "BUY" && this.cash < notional + fee) {
      throw new PaperTradingError("Insufficient paper cash", "PAPER_INSUFFICIENT_CASH");
    }

    const orderId = this.idFactory();
    const timestamp = new Date(this.clock()).toISOString();
    const trade = {
      orderId, symbol, side, quantity,
      referencePrice: quote.price, fillPrice, notional, fee,
      quoteSource: quote.source, quoteTimestamp: quote.timestamp, timestamp
    };

    if (side === "BUY") {
      this.cash = roundMoney(this.cash - notional - fee);
      const oldQuantity = existing?.quantity ?? 0;
      const oldCost = (existing?.averageCost ?? 0) * oldQuantity;
      const newQuantity = oldQuantity + quantity;
      this.positions.set(symbol, {
        quantity: newQuantity,
        averageCost: roundPrice((oldCost + notional + fee) / newQuantity)
      });
    } else {
      this.cash = roundMoney(this.cash + notional - fee);
      const realized = roundMoney((fillPrice - existing.averageCost) * quantity - fee);
      this.realizedPnl += realized;
      const remaining = existing.quantity - quantity;
      if (remaining === 0) this.positions.delete(symbol);
      else this.positions.set(symbol, { ...existing, quantity: remaining });
      trade.realizedPnl = realized;
    }

    const result = { accepted: true, status: "filled", order: { ...trade } };
    this.orders.push({ ...result.order });
    this.trades.push({ ...trade });
    this.idempotency.set(idempotencyKey, { request, result: structuredClone(result) });
    return result;
  }

  static fromSnapshot(snapshot, options = {}) {
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot) || snapshot.schemaVersion !== 1) {
      throw new PaperTradingError("Unsupported or malformed paper snapshot", "PAPER_SNAPSHOT_INVALID");
    }
    const paper = new PaperTradingEngine({
      ...options,
      initialCash: snapshot.initialCash,
      feeRate: snapshot.feeRate,
      slippageBps: snapshot.slippageBps,
      maxOrderNotional: snapshot.maxOrderNotional,
      maxQuoteAgeMs: snapshot.maxQuoteAgeMs
    });
    if (typeof snapshot.cash !== "number" || !Number.isFinite(snapshot.cash) || snapshot.cash < 0
      || typeof snapshot.realizedPnl !== "number" || !Number.isFinite(snapshot.realizedPnl)
      || !snapshot.positions || typeof snapshot.positions !== "object" || Array.isArray(snapshot.positions)
      || !Array.isArray(snapshot.orders) || snapshot.orders.length > 100000
      || !Array.isArray(snapshot.trades) || snapshot.trades.length > 100000
      || !snapshot.idempotency || typeof snapshot.idempotency !== "object" || Array.isArray(snapshot.idempotency)) {
      throw new PaperTradingError("Paper snapshot state is outside validated bounds", "PAPER_SNAPSHOT_INVALID");
    }
    if (snapshot.orders.length !== snapshot.trades.length
      || Object.keys(snapshot.idempotency).length !== snapshot.orders.length) {
      throw new PaperTradingError("Paper snapshot order, trade and idempotency histories are inconsistent", "PAPER_SNAPSHOT_INVALID");
    }

    let reconstructedCash = paper.initialCash;
    let reconstructedRealizedPnl = 0;
    const reconstructedPositions = new Map();
    const seenOrderIds = new Set();
    const tradesByOrderId = new Map();

    for (let index = 0; index < snapshot.trades.length; index += 1) {
      const trade = snapshot.trades[index];
      if (!trade || typeof trade !== "object" || Array.isArray(trade)
        || typeof trade.orderId !== "string" || !trade.orderId || seenOrderIds.has(trade.orderId)
        || typeof trade.symbol !== "string" || !/^[A-Z0-9][A-Z0-9._-]{0,23}$/.test(trade.symbol)
        || !["BUY", "SELL"].includes(trade.side)
        || !Number.isSafeInteger(trade.quantity) || trade.quantity < 1
        || ![trade.referencePrice, trade.fillPrice, trade.notional, trade.fee].every(
          (value) => typeof value === "number" && Number.isFinite(value)
        )
        || trade.referencePrice <= 0 || trade.fillPrice <= 0 || trade.notional <= 0 || trade.fee < 0
        || trade.notional !== roundMoney(trade.fillPrice * trade.quantity)
        || typeof trade.quoteSource !== "string" || !trade.quoteSource.trim()
        || typeof trade.quoteTimestamp !== "string" || !Number.isFinite(Date.parse(trade.quoteTimestamp))
        || typeof trade.timestamp !== "string" || !Number.isFinite(Date.parse(trade.timestamp))) {
        throw new PaperTradingError("Paper snapshot contains an invalid trade record", "PAPER_SNAPSHOT_INVALID");
      }
      if (JSON.stringify(snapshot.orders[index]) !== JSON.stringify(trade)) {
        throw new PaperTradingError("Paper snapshot order and trade records differ", "PAPER_SNAPSHOT_INVALID");
      }
      seenOrderIds.add(trade.orderId);
      tradesByOrderId.set(trade.orderId, trade);

      const current = reconstructedPositions.get(trade.symbol);
      if (trade.side === "BUY") {
        reconstructedCash = roundMoney(reconstructedCash - trade.notional - trade.fee);
        const oldQuantity = current?.quantity ?? 0;
        const oldCost = (current?.averageCost ?? 0) * oldQuantity;
        const nextQuantity = oldQuantity + trade.quantity;
        reconstructedPositions.set(trade.symbol, {
          quantity: nextQuantity,
          averageCost: roundPrice((oldCost + trade.notional + trade.fee) / nextQuantity)
        });
        if (Object.hasOwn(trade, "realizedPnl")) {
          throw new PaperTradingError("BUY trade cannot contain realized P&L", "PAPER_SNAPSHOT_INVALID");
        }
      } else {
        if (!current || current.quantity < trade.quantity) {
          throw new PaperTradingError("Paper snapshot contains a short or oversold position", "PAPER_SNAPSHOT_INVALID");
        }
        reconstructedCash = roundMoney(reconstructedCash + trade.notional - trade.fee);
        const realized = roundMoney((trade.fillPrice - current.averageCost) * trade.quantity - trade.fee);
        if (trade.realizedPnl !== realized) {
          throw new PaperTradingError("Paper snapshot realized P&L does not reconcile", "PAPER_SNAPSHOT_INVALID");
        }
        reconstructedRealizedPnl = roundMoney(reconstructedRealizedPnl + realized);
        const remaining = current.quantity - trade.quantity;
        if (remaining === 0) reconstructedPositions.delete(trade.symbol);
        else reconstructedPositions.set(trade.symbol, { ...current, quantity: remaining });
      }
    }

    if (reconstructedCash < 0 || reconstructedCash !== roundMoney(snapshot.cash)
      || reconstructedRealizedPnl !== roundMoney(snapshot.realizedPnl)) {
      throw new PaperTradingError("Paper snapshot cash or realized P&L does not reconcile to trade history", "PAPER_SNAPSHOT_INVALID");
    }
    const storedPositions = Object.entries(snapshot.positions);
    if (storedPositions.length !== reconstructedPositions.size) {
      throw new PaperTradingError("Paper snapshot positions do not reconcile to trade history", "PAPER_SNAPSHOT_INVALID");
    }
    for (const [symbol, position] of storedPositions) {
      const expected = reconstructedPositions.get(symbol);
      if (!expected || !position || position.quantity !== expected.quantity
        || position.averageCost !== expected.averageCost) {
        throw new PaperTradingError("Paper snapshot positions do not reconcile to trade history", "PAPER_SNAPSHOT_INVALID");
      }
    }

    for (const [key, record] of Object.entries(snapshot.idempotency)) {
      const order = record?.result?.order;
      const persistedTrade = order?.orderId ? tradesByOrderId.get(order.orderId) : undefined;
      if (!/^[A-Za-z0-9._:-]{16,128}$/.test(key) || !record || typeof record !== "object"
        || !record.request || !record.result || record.result.accepted !== true
        || record.result.status !== "filled" || !order || !persistedTrade
        || JSON.stringify(order) !== JSON.stringify(persistedTrade)
        || record.request.symbol !== persistedTrade.symbol
        || record.request.side !== persistedTrade.side
        || record.request.quantity !== persistedTrade.quantity) {
        throw new PaperTradingError("Paper snapshot contains an invalid idempotency record", "PAPER_SNAPSHOT_INVALID");
      }
      paper.idempotency.set(key, structuredClone(record));
    }

    paper.cash = roundMoney(snapshot.cash);
    paper.realizedPnl = roundMoney(snapshot.realizedPnl);
    paper.positions = reconstructedPositions;
    paper.orders = snapshot.orders.map((order) => structuredClone(order));
    paper.trades = snapshot.trades.map((trade) => structuredClone(trade));
    return paper;
  }
  snapshot() {
    return {
      schemaVersion: 1,
      initialCash: this.initialCash,
      cash: this.cash,
      feeRate: this.feeRate,
      slippageBps: this.slippageBps,
      maxOrderNotional: this.maxOrderNotional,
      maxQuoteAgeMs: this.maxQuoteAgeMs,
      realizedPnl: this.realizedPnl,
      positions: Object.fromEntries([...this.positions.entries()].map(([symbol, value]) => [symbol, { ...value }])),
      orders: this.orders.map((order) => ({ ...order })),
      trades: this.trades.map((trade) => ({ ...trade })),
      idempotency: Object.fromEntries([...this.idempotency.entries()].map(([key, record]) => [key, structuredClone(record)]))
    };
  }
}


/**
 * Replay a bounded, ordered set of explicit offline fixtures.
 * Each item is { order, quote }; no market-data or broker I/O is performed.
 */
export function replayPaperOrders(fixtures, engineOptions = {}) {
  if (!Array.isArray(fixtures) || fixtures.length > 10000) {
    throw new PaperTradingError("Replay fixtures must be an array of at most 10,000 entries", "PAPER_REPLAY_INVALID");
  }
  const replayEngine = new PaperTradingEngine(engineOptions);
  const results = [];
  for (let index = 0; index < fixtures.length; index += 1) {
    const fixture = fixtures[index];
    if (!fixture || typeof fixture !== "object" || Array.isArray(fixture)) {
      throw new PaperTradingError(`Replay fixture ${index} must be an object`, "PAPER_REPLAY_INVALID");
    }
    results.push(replayEngine.submitMarketOrder(fixture.order, fixture.quote));
  }
  return { schemaVersion: 1, processed: results.length, results, snapshot: replayEngine.snapshot() };
}
