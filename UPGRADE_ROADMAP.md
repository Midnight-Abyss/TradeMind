# TradeMind Upgrade Roadmap

## Objective
Separate market research, paper simulation and broker execution. Protect credentials and capital before adding more strategies or agents.

## Priority map (each tier ordered easiest → hardest)

### P0 — Execution safety
1. Default Dhan integration to sandbox across the adapter and standalone router. **Done.**
2. Require application bearer authentication, server-side broker credentials and all four live gates across generic execution, Dhan adapter and Dhan router. **Done; tests cover bypass attempts.**
3. Validate order IDs, exchange, side, quantity, order type and product type before broker calls. **Basic validation implemented.**
4. Enforce a global kill switch, default one-unit cap, per-order notional ceiling and LIMIT-only live orders until trusted market-price checks exist. **Implemented and tested; malformed explicit notional limits now block live orders rather than falling back to a higher ceiling.**
5. Add durable per-position, daily-loss, open-order and instrument exposure limits with broker reconciliation. **Partial:** Dhan live HTTP order submissions require a durable pending-order reservation bounded by account and instrument notional; positions, holdings, daily loss and operator reconciliation/release remain open.
6. Revoke and rotate any broker credential that was ever committed; redacting the current README does not erase Git history. **Operator action required.**
7. Keep broker credentials server-side; the Dhan router no longer accepts client-supplied broker credentials. **Done.**

### P1 — Risk and order integrity
1. Validate symbol, side, quantity, price, product type and exchange against broker metadata.
2. Enforce per-order notional, per-position, daily loss, open-order and instrument limits server-side.
3. Add idempotency keys, durable order intent and broker reconciliation.
4. Separate paper/live account identities and persist an auditable mode transition.
5. Add kill switch, stale-market-data rejection and manual approval for live orders.

### P2 — Strategy validity
1. Version strategy inputs and data snapshots.
2. Add walk-forward validation, out-of-sample evaluation, fees, slippage and market-impact modelling.
3. Prevent look-ahead bias and survivorship bias in backtests.
4. Compare strategies against simple baselines and report drawdown, volatility and risk-adjusted metrics.

### P3 — Advanced execution
1. Add broker adapters behind a shared, tested contract.
2. Add event-driven portfolio accounting and replay.
3. Add multi-agent strategy research only after deterministic evaluation and risk gates are complete.

## Non-linear implementation workflow
Work on sandbox and test infrastructure while live-risk features are blocked. Complete one adapter or risk-control slice at a time, verify with deterministic fixtures, document, and commit to `main`. Never turn on live trading as part of CI.

## Exit criteria
No default live orders, no secrets in source, deterministic paper replay, risk limits enforced at the final order boundary, and reconciliation evidence for every order.


## Completed implementation slice — execution-engine risk gate

- [x] Apply the shared kill-switch and quantity cap inside `ExecutionEngine`, not only at the Dhan adapter boundary.
- [x] Apply live LIMIT-only and notional checks when the engine is given an explicitly live Dhan adapter.
- [x] Reject invalid capital and price inputs before order submission.
- [x] Treat broker error/rejection responses as rejected orders; do not record them as open positions.
- [x] Size orders using a copied intent object so the caller's signal is not mutated.
- [ ] Persist order intents and daily risk state; this slice remains an in-process control and is not a durable risk ledger.
- [x] Remove the mock JSON-storage fallback and fabricated 100,000-unit portfolio balance. Storage operations now fail closed until an explicit adapter is initialized; durable SQLite/PostgreSQL implementation remains open.


## Implementation update — 2026-12-13

### Pre-trade validation
- Reject non-finite and non-positive prices in sandbox and live validation paths, with regression coverage for NaN, infinities, zero and negative prices.

This slice is committed to `main`. CI and regression-test status are tracked in the implementation batch report; unresolved higher-priority roadmap items remain open.


## Durable trade ledger and order-intent boundary (implemented)

- Added a PostgreSQL adapter for trade events, portfolio snapshots, signals, performance reads, and durable order intents.
- The generic live execution route is now fail-closed for Upstox and Shoonya: it returns HTTP 503 with `executionSubmitted: false` and makes no broker network request until broker-specific submission and authoritative reconciliation adapters exist.
- The PostgreSQL order-intent adapter remains available as a persistence primitive, but the generic route no longer creates an intent that it cannot safely execute or reconcile.
- The dedicated Dhan router remains separate. Existing multi-flag live-execution gates remain in place, and no database credentials or broker credentials are committed.
- Deployment still requires provisioning PostgreSQL, configuring `DATABASE_URL`, applying network/TLS policy, and testing reconciliation against the selected broker in paper mode before any live activation.


## Implementation update — 2026-12-13 (order-intent reconciliation)

- Added explicit PostgreSQL order-intent lookup and a guarded reconciliation transition from `created` or `reconciliation_required` to `accepted` or `rejected`.
- Resolution requires a non-empty authoritative broker response object; terminal outcomes cannot be silently overwritten.
- This is a storage primitive, not an operator-facing reconciliation workflow. A trusted operator/service must obtain broker-side evidence before calling it. No automatic retry or live-order activation is introduced.
- Remaining P0: persist daily and per-position exposure limits, implement broker-side reconciliation retrieval, and validate crash recovery against a paper account.


## Implementation update — 2026-12-13 (durable intent validation)

- The PostgreSQL adapter now validates the idempotency key, supported generic broker, symbol, side, quantity, order type and price semantics before inserting an order intent.
- Validation is enforced at the persistence boundary as well as the API boundary, so direct adapter callers cannot persist malformed order intents.
- Regression tests cover invalid identifiers, broker names, sides, quantities, order types and non-finite limit prices.
- This does not introduce a broker adapter, order execution, or exposure ledger; those remain separate roadmap items.


## Implementation update — 2026-12-13 (generic broker execution boundary)

- Removed the shared generic `/v2/orders` request path for Upstox and Shoonya; those broker APIs must not be treated as interchangeable.
- The generic live route now returns an explicit not-submitted response and never calls `fetch` or writes an order intent.
- Added a regression test that enables all live flags, submits a valid bounded limit order, and proves zero outbound broker requests occur.
- The Dhan-specific adapter and router are unaffected by this generic-route guard.


## Implementation update — 2026-12-13 (broker evidence contract)

- Tightened the explicit order-intent reconciliation primitive: evidence must identify the same supported broker, a bounded broker order ID, a matching observed terminal status, a parseable observation timestamp, and the fixed broker-API evidence source.
- The conditional database update now binds the intent to its broker as well as its current state.
- This validates the shape and consistency of supplied evidence; it does not fetch or cryptographically attest to broker data. A trusted broker-specific reconciliation adapter remains required before live execution.


## Implementation update — 2026-12-14 (read-only broker reconciliation)

- Added separate Upstox and Shoonya read-only order lookup clients using their documented, non-interchangeable API contracts.
- Upstox lookup uses the authenticated `GET /v2/order/details?order_id=...` endpoint. Shoonya lookup uses its `POST /NorenWClientAPI/OrderBook` form request and selects exactly one matching Noren order ID.
- Normalized evidence includes broker order ID, symbol, requested quantity, side, normalized status, raw provider status, observation timestamp and source.
- Added `reconcileOrderIntent()` to compare the provider record with the durable intent before attempting resolution.
- PostgreSQL repeats the broker, symbol, side and quantity match in the conditional update. This prevents callers from resolving an intent using evidence for a different order.
- Only provider `COMPLETE` and `REJECTED` states resolve. Open, pending, partially filled, cancelled, missing, ambiguous and unknown states remain unresolved.
- Tests cover both provider request contracts, mismatched IDs, provider errors, duplicate Shoonya matches, pending states, order mismatch and intent binding.
- This remains read-only reconciliation. No order submission, modification, cancellation, portfolio mutation, exposure accounting or financial ledger posting is introduced. Generic Upstox/Shoonya live execution remains disabled.
- Remaining P0: provider-specific submission semantics, durable client correlation identifiers, crash-safe submission workflow, broker-specific exposure reconciliation, and an audited operator workflow for ambiguous outcomes.


## Implementation update — 2026-12-14 (durable pending-order reservation foundation)

- Added PostgreSQL tables for risk reservations and an append-only reserve/release audit trail.
- Added account-scoped transaction advisory locking around aggregate checks, preventing concurrent reservations from both passing against the same pending-order notional.
- Added account-level and instrument-level pending-notional ceilings supplied explicitly by the caller; invalid or missing limits fail closed.
- Bound reservation idempotency keys to account, instrument and notional. Conflicting reuse and repeat release are rejected.
- Reservations remain held until an explicit release with an attributable actor and reason. No TTL or automatic expiry is used because broker submission timeouts can be ambiguous.
- Added deterministic adapter tests for transaction locking, idempotency, limit enforcement, malformed inputs and audited release.

**Scope limitation:** this commit provides a durable reservation primitive, not an active end-to-end trading gate. It is not yet integrated into Dhan or generic broker submission, and it does not account for broker-confirmed fills, open positions, holdings, P&L or daily loss. Live execution must remain disabled until those integrations and reconciliation paths are complete.


## Implementation update — 2026-12-14 (Dhan live-route reservation gate)

- Wired PostgreSQL pending-order reservations into the authenticated Dhan HTTP order route. Live submissions require a safe idempotency key, configured PostgreSQL, and explicit positive account/instrument pending-notional ceilings; the reservation is created before the broker request.
- A retry using the same key is rejected without another broker submission. A broker timeout or ambiguous response leaves the reservation held; no TTL silently releases capacity.
- The standalone `DhanAdapter` now blocks live submissions unless a trusted durable reservation callback is injected. Sandbox behavior remains unchanged.
- CI verifies that missing durable storage blocks the Dhan live route before any outbound request, and that the standalone adapter requires reservation injection.

**Remaining release gates:** pending reservations are not filled-position exposure. There is no automatic broker reconciliation/release workflow yet, and the system still lacks authoritative holdings/positions ingestion, daily-loss accounting, and multi-account identity verification. Do not enable live trading until these controls are integrated and operationally validated.


- Live Dhan order modification is explicitly blocked until the existing reservation can be safely adjusted and reconciled; cancellation does not automatically release pending capacity.


## Implementation update — 2026-12-14 (Dhan correlation-based reconciliation)

- Derive and persist a stable broker correlation ID from each live-order idempotency key before contacting Dhan. This enables lookup when the submit response is lost or times out.
- Corrected Dhan v2 order payload mapping to documented broker field names and exchange-segment values; application-internal `exchange`/`symbolToken` names are no longer sent as if they were Dhan API fields.
- Added an authenticated read-only reconciliation endpoint using Dhan's order-by-correlation-ID lookup.
- Broker evidence must match the stored correlation ID, security ID, exchange segment, transaction side and requested quantity before it is accepted.
- Persist each broker observation separately; reject decreasing cumulative fill quantities, broker-order-ID changes, invalid statuses and terminal-state regressions.
- No automatic reservation release occurs. Partial fills and traded orders remain reserved until position/exposure accounting exists; rejected/cancelled/expired release requires a separate audited operator workflow.
- CI covers broker payload mapping, correlation binding, evidence validation, monotonic observations and sandbox behavior.

**Remaining:** tradebook-level fill reconciliation, authoritative positions/holdings, daily loss accounting, and a separate release workflow with explicit operator authorization.


- Added a separately authenticated reservation-release endpoint. It requires a dedicated operator token and server-configured operator identity, and PostgreSQL only releases a reservation after a broker observation from the preceding five minutes confirms REJECTED, CANCELLED or EXPIRED with zero fills. Filled or partially filled orders remain held.

## Implementation update — 2026-12-14 (reservation release boundary)

- Generic operator release now refuses reservations tagged for Dhan. Dhan capacity can only be released through the broker-reconciliation-specific path, which requires a recent terminal broker observation, zero cumulative fills, an exact correlation binding, and an attributable operator reason.
- This closes a direct storage-adapter bypass of the broker-evidence release contract. Partially filled orders remain held until position/exposure accounting exists; no live-trading activation is implied.


## Implementation update — 2026-12-14 (Dhan reservation release evidence provenance)

- Tightened the Dhan reservation-release boundary: a recent terminal/zero-fill broker observation is no longer sufficient if it came only from the initial order-submit response. Release now requires the latest persisted observation to originate from the authenticated read-only correlation lookup, in addition to exact correlation binding, terminal REJECTED/CANCELLED/EXPIRED status, zero cumulative fills, freshness and operator attribution.
- Added regression coverage proving an initial submit response cannot release reserved capacity while a correlation lookup can. This reduces the risk of treating an incomplete or stale submit response as authoritative cancellation evidence.


## Cloud experimentation plan — 2026-12-14

A project-specific alternatives matrix and prioritized, non-linear implementation path is maintained in [docs/EXPERIMENTAL_ALTERNATIVES.md](docs/EXPERIMENTAL_ALTERNATIVES.md). The plan separates low-risk local contract work, opt-in cloud prototypes, and production-only validation. No paid AWS resources or external provider accounts were provisioned as part of this planning commit. Local/offline behavior remains the baseline; provider migrations require parity tests and explicit operational approval.


## Cloud experiment implementation — 2026-12-14

- Added a versioned, bounded reconciliation-job envelope suitable for SQS/EventBridge delivery. It carries broker/account/correlation/idempotency context only; it does not submit or execute broker orders.
