const BROKERS = new Set(["dhan", "upstox", "shoonya"]);
const SAFE_ID = /^[A-Za-z0-9._:-]{16,128}$/;
const SCOPE = /^[A-Za-z0-9._:-]{1,96}$/;

export function createReconciliationJob(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Reconciliation job input must be an object");
  }
  const { broker, accountScope, correlationId, idempotencyKey, requestedAt, requestedBy } = input;
  if (!BROKERS.has(broker)) throw new TypeError("Unsupported broker");
  if (typeof accountScope !== "string" || !SCOPE.test(accountScope)) {
    throw new TypeError("A valid account scope is required");
  }
  if (typeof correlationId !== "string" || !SAFE_ID.test(correlationId)) {
    throw new TypeError("A valid broker correlation ID is required");
  }
  if (typeof idempotencyKey !== "string" || !SAFE_ID.test(idempotencyKey)) {
    throw new TypeError("A valid idempotency key is required");
  }
  if (typeof requestedAt !== "string" || !Number.isFinite(Date.parse(requestedAt))) {
    throw new TypeError("A valid request timestamp is required");
  }
  if (typeof requestedBy !== "string" || !requestedBy.trim() || requestedBy.length > 128) {
    throw new TypeError("A bounded requesting actor is required");
  }
  return Object.freeze({
    version: 1,
    type: "broker.reconciliation.requested",
    broker,
    accountScope,
    correlationId,
    idempotencyKey,
    requestedAt: new Date(requestedAt).toISOString(),
    requestedBy: requestedBy.trim()
  });
}

export function parseReconciliationJob(value) {
  let input = value;
  if (typeof value === "string") {
    try { input = JSON.parse(value); } catch { throw new TypeError("Malformed reconciliation job JSON"); }
  }
  if (!input || input.version !== 1 || input.type !== "broker.reconciliation.requested") {
    throw new TypeError("Unsupported reconciliation job envelope");
  }
  return createReconciliationJob(input);
}
