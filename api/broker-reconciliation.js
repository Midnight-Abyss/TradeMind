/**
 * Read-only broker order reconciliation clients.
 *
 * These adapters never place, modify, or cancel orders. Credentials are
 * injected by the caller and must come from a server-side secret store.
 */
const BROKER_ORIGINS = Object.freeze({
  upstox: "https://api.upstox.com",
  shoonya: "https://api.shoonya.com"
});

export class BrokerReconciliationError extends Error {
  constructor(message) {
    super(message);
    this.name = "BrokerReconciliationError";
  }
}

function requireFetch(fetchImpl) {
  if (typeof fetchImpl !== "function") throw new TypeError("A fetch implementation is required");
  return fetchImpl;
}

function requireIdentifier(value, label) {
  if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(value)) {
    throw new TypeError(`Invalid ${label}`);
  }
  return value;
}

function requireToken(value) {
  if (typeof value !== "string" || value.length < 8 || value.length > 4096 || /[\r\n]/.test(value)) {
    throw new TypeError("A valid server-side broker access token is required");
  }
  return value;
}

function parseOrderState(status) {
  if (typeof status !== "string") throw new BrokerReconciliationError("Broker order has no status");
  const normalized = status.trim().toUpperCase().replace(/[ -]+/g, "_");
  // The persistence layer has only accepted/rejected terminal outcomes.
  // Only provider-complete orders may resolve as accepted; open, pending,
  // partially filled, cancelled and unknown states remain unresolved.
  const accepted = new Set(["COMPLETE", "COMPLETED"]);
  if (accepted.has(normalized)) return "accepted";
  if (normalized === "REJECTED") return "rejected";
  return "pending";
}

function finiteQuantity(value, label) {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > 1000000) {
    throw new BrokerReconciliationError(`Broker returned invalid ${label}`);
  }
  return number;
}

function normalizeUpstoxOrder(payload, expectedOrderId) {
  if (!payload || payload.status !== "success" || !payload.data || typeof payload.data !== "object") {
    throw new BrokerReconciliationError("Upstox did not return a successful order record");
  }
  const order = payload.data;
  if (order.order_id !== expectedOrderId) {
    throw new BrokerReconciliationError("Upstox order ID does not match the requested order");
  }
  const transactionType = order.transaction_type;
  if (!["BUY", "SELL"].includes(transactionType)) {
    throw new BrokerReconciliationError("Upstox returned an invalid transaction type");
  }
  if (typeof order.trading_symbol !== "string" || !/^[A-Za-z0-9._-]{1,32}$/.test(order.trading_symbol)) {
    throw new BrokerReconciliationError("Upstox returned an invalid trading symbol");
  }
  return {
    broker: "upstox",
    brokerOrderId: order.order_id,
    symbol: order.trading_symbol,
    quantity: finiteQuantity(order.quantity, "order quantity"),
    side: transactionType,
    observedStatus: parseOrderState(order.status),
    rawStatus: String(order.status),
    observedAt: new Date().toISOString(),
    source: "broker-api"
  };
}

function normalizeShoonyaOrder(payload, expectedOrderId) {
  if (payload && !Array.isArray(payload) && payload.stat === "Not_Ok") {
    throw new BrokerReconciliationError("Shoonya rejected the order-book request");
  }
  if (!Array.isArray(payload)) {
    throw new BrokerReconciliationError("Shoonya order book response is not an array");
  }
  const matches = payload.filter((item) => item && item.norenordno === expectedOrderId);
  if (matches.length !== 1) {
    throw new BrokerReconciliationError(matches.length ? "Shoonya returned duplicate order IDs" : "Shoonya order was not found");
  }
  const order = matches[0];
  if (order.stat !== "Ok") throw new BrokerReconciliationError("Shoonya order record is not valid");
  const side = order.trantype === "B" ? "BUY" : order.trantype === "S" ? "SELL" : null;
  if (!side) throw new BrokerReconciliationError("Shoonya returned an invalid transaction type");
  if (typeof order.tsym !== "string" || !/^[A-Za-z0-9._-]{1,32}$/.test(order.tsym)) {
    throw new BrokerReconciliationError("Shoonya returned an invalid trading symbol");
  }
  return {
    broker: "shoonya",
    brokerOrderId: order.norenordno,
    symbol: order.tsym,
    quantity: finiteQuantity(order.qty, "order quantity"),
    side,
    observedStatus: parseOrderState(order.status),
    rawStatus: String(order.status),
    observedAt: new Date().toISOString(),
    source: "broker-api"
  };
}

export class UpstoxOrderReconciliationClient {
  constructor({ accessToken, fetchImpl = globalThis.fetch } = {}) {
    this.accessToken = requireToken(accessToken);
    this.fetchImpl = requireFetch(fetchImpl);
  }

  async getOrder(brokerOrderId) {
    const id = requireIdentifier(brokerOrderId, "Upstox order ID");
    if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) throw new TypeError("Invalid Upstox order ID");
    const url = new URL("/v2/order/details", BROKER_ORIGINS.upstox);
    url.searchParams.set("order_id", id);
    const response = await this.fetchImpl(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${this.accessToken}`, Accept: "application/json" }
    });
    if (!response || !response.ok) throw new BrokerReconciliationError("Upstox order lookup failed");
    let payload;
    try { payload = await response.json(); }
    catch { throw new BrokerReconciliationError("Upstox returned invalid JSON"); }
    return normalizeUpstoxOrder(payload, id);
  }
}

export class ShoonyaOrderReconciliationClient {
  constructor({ accessToken, userId, fetchImpl = globalThis.fetch } = {}) {
    this.accessToken = requireToken(accessToken);
    if (typeof userId !== "string" || !/^[A-Za-z0-9._-]{1,32}$/.test(userId)) {
      throw new TypeError("A valid Shoonya user ID is required");
    }
    this.userId = userId;
    this.fetchImpl = requireFetch(fetchImpl);
  }

  async getOrder(brokerOrderId) {
    const id = requireIdentifier(brokerOrderId, "Shoonya order ID");
    const response = await this.fetchImpl(
      new URL("/NorenWClientAPI/OrderBook", BROKER_ORIGINS.shoonya),
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json"
        },
        body: new URLSearchParams({
          jData: JSON.stringify({ uid: this.userId }),
          jKey: this.accessToken
        }).toString()
      }
    );
    if (!response || !response.ok) throw new BrokerReconciliationError("Shoonya order-book lookup failed");
    let payload;
    try { payload = await response.json(); }
    catch { throw new BrokerReconciliationError("Shoonya returned invalid JSON"); }
    return normalizeShoonyaOrder(payload, id);
  }
}

export async function reconcileOrderIntent(adapter, intentId, brokerClient, brokerOrderId) {
  if (!adapter || typeof adapter.getOrderIntent !== "function" ||
      typeof adapter.resolveOrderIntent !== "function") {
    throw new TypeError("A durable order-intent adapter is required");
  }
  const intent = await adapter.getOrderIntent(intentId);
  if (!intent) throw new BrokerReconciliationError("Order intent was not found");
  if (!["created", "reconciliation_required"].includes(intent.status)) {
    throw new BrokerReconciliationError("Order intent is already terminal");
  }
  if (!brokerClient || typeof brokerClient.getOrder !== "function") {
    throw new TypeError("A broker-specific read-only reconciliation client is required");
  }
  const evidence = await brokerClient.getOrder(brokerOrderId);
  const storedOrder = intent.order_data;
  if (evidence.broker !== intent.broker ||
      evidence.symbol !== storedOrder.symbol ||
      evidence.quantity !== storedOrder.qty ||
      evidence.side !== storedOrder.action) {
    throw new BrokerReconciliationError("Broker order does not match the durable order intent");
  }
  if (evidence.observedStatus === "pending") {
    return { resolved: false, reason: "Broker order remains non-terminal", evidence };
  }
  await adapter.resolveOrderIntent(intentId, evidence.observedStatus, evidence);
  return { resolved: true, status: evidence.observedStatus, evidence };
}
