# TradeMind Upgrade Roadmap

## Objective
Separate market research, paper simulation and broker execution. Protect credentials and capital before adding more strategies or agents.

## Priority map (each tier ordered easiest → hardest)

### P0 — Execution safety
1. Default Dhan integration to sandbox across the adapter and standalone router. **Done.**
2. Require application bearer authentication, server-side broker credentials and all four live gates across generic execution, Dhan adapter and Dhan router. **Done; tests cover bypass attempts.**
3. Validate order IDs, exchange, side, quantity, order type and product type before broker calls. **Basic validation implemented.**
4. Enforce a global kill switch, default one-unit cap, per-order notional ceiling and LIMIT-only live orders until trusted market-price checks exist. **Implemented and tested; malformed explicit notional limits now block live orders rather than falling back to a higher ceiling.**
5. Add durable per-position, daily-loss, open-order and instrument exposure limits with broker reconciliation. **Not yet implemented.**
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
Work on sandbox and test infrastructure while live-risk features are blocked. Complete one adapter or risk-control slice at a time, verify with deterministic fixtures, document, and commit to `master`. Never turn on live trading as part of CI.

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


## Implementation update — 2026-12-14 (market-data provenance and synthetic-signal removal)

- Removed hardcoded NIFTY/BANK NIFTY/SENSEX prices from the server quote path. The route now consumes timestamped third-party quote series and reports unavailable when the provider fails or returns no valid close.
- Added a 10-second provider request timeout in the Yahoo Finance connector.
- Removed fabricated sentiment values and hardcoded buy/sell recommendations from chat responses; the static signal route now returns HTTP 503 until a verified strategy and risk-validation pipeline is connected.
- This does not establish market-data licensing, uptime, exchange-authoritative accuracy, or real-time delivery. Provider timestamps and outage states remain visible to callers.

- Added Node regression tests for provider timestamp/price derivation, invalid quote rejection and the disabled static signal endpoint.


## Implementation update — 2026-12-14 (read-only broker reconciliation adapters)

- Restored the missing broker-reconciliation module required by the existing regression suite, implementing read-only Upstox single-order lookup and Shoonya OrderBook lookup with distinct provider contracts.
- Added strict broker order-ID, identity, quantity, side, status and timestamp validation, bounded request timeouts, and evidence binding against persisted order intent fields.
- Pending broker state remains unresolved; mismatched or malformed evidence cannot reach the durable intent transition.
- These adapters do not submit, modify or cancel orders. The generic live execution route remains HTTP 503 until submission semantics, durable intent, broker-side reconciliation and exposure accounting are integrated and reviewed.

- Disabled remaining static evolution, news and strategy-list responses. They now return explicit HTTP 503 unavailable states until real state/provider/registry implementations are connected; regression tests assert no fabricated state is returned.


## Implementation update — 2026-12-14 (broker timestamp provenance)

- Removed the Shoonya reconciliation fallback that substituted the local current time when the provider omitted its order timestamp.
- Broker evidence now fails closed when neither provider timestamp field is present or parseable; a locally generated timestamp can no longer be mistaken for broker-observed evidence.
- Added a regression test for missing provider timestamps. The broker adapters remain read-only and are not connected to live order submission.
- Timestamp parsing additionally requires an explicit UTC marker or numeric timezone offset to avoid host-local interpretation of naive date strings.


## Implementation update — 2026-12-14 (live execution fail-closed gate)

- The shared risk gate now requires all four explicit live-execution controls: execution enabled, live mode selected, live-trading enablement, and the exact operator acknowledgement.
- Direct `ExecutionEngine` callers can no longer bypass the server's multi-flag gate merely by supplying a live broker adapter. Sandbox execution remains available.
- Added regression coverage for default-disabled live orders and explicit live-order configuration. This does not enable trading; the generic HTTP route still returns `503` until broker-specific submission and authoritative reconciliation are implemented.
- Validation: TradeMind API CI passed on commit `b5491d6f70fdb1bd4bb682daa60733e909cca2bd` (run 49346048354).


## Implementation update — 2026-12-14 (storage-bound broker evidence validation)

- The PostgreSQL adapter now reloads the persisted order intent before accepting a reconciliation transition.
- Broker evidence must bind to the same broker, order ID format, symbol, quantity, side and terminal status, and must carry the explicit `broker-api` provenance marker plus a timezone-qualified timestamp.
- Direct adapter callers can no longer resolve an order using an arbitrary non-empty JSON object. The broker-specific route remains read-only and live submission remains disabled.
- This is validation at the persistence boundary; it does not replace signed broker responses, independent broker-side audit trails or crash-recovery testing.


## Implementation update — 2026-12-14 (Dhan live mutation release gate)

- Disabled live Dhan order submission, modification and cancellation in both the authenticated Hono routes and the direct `DhanAdapter` class, even when all four operator acknowledgement flags are present.
- Read-only live market-data/profile access remains separately governed by the existing route authentication and provider configuration; sandbox order simulation remains available.
- Regression tests prove that valid live mutation requests return HTTP 503 or a non-submitted adapter result and make zero broker network calls.
- This is an intentional release hold until durable order intents, portfolio/position exposure reservations, broker-side reconciliation and crash-safe recovery are integrated. The acknowledgement flags alone are not a production authorization boundary.


## Implementation update — 2026-12-14 (portfolio-wide live execution hold)

- Added a release-hold check inside the shared `ExecutionEngine`, before any broker mutation. It blocks live adapters even when all four operator enablement/acknowledgement flags are set.
- This closes the generic execution path that could otherwise pass the risk gate for a bounded live LIMIT order and call an adapter outside the Dhan-specific route/adapter guard.
- Added a regression test that enables every live flag, supplies an explicitly live adapter and a valid bounded LIMIT order, then verifies zero broker calls and `LIVE_EXECUTION_NOT_RELEASED`.
- Sandbox execution remains available. Live execution remains disabled until durable account/portfolio-scoped exposure reservations, broker reconciliation and crash recovery are implemented and qualified.


## Implementation update — 2026-12-14 (portfolio exposure reservation groundwork)

- Added PostgreSQL storage primitives for portfolio-scoped exposure reservations, using a transaction-scoped advisory lock per portfolio, a bounded notional limit, unique idempotency keys and explicit release.
- Added tests for transaction rollback, duplicate reservation rejection, and portfolio exposure limit enforcement.
- This is storage groundwork only. It is not wired into order submission, has no account-to-portfolio authorization mapping yet, and does not account for broker-side fills, open positions, derivatives margin, FX, fees or price slippage. Live execution therefore remains blocked by the shared execution-engine release hold.


### Exposure reservation arithmetic refinement

- Reservation unit prices, limits and notional totals now use fixed-point integer arithmetic at eight decimal places before reaching PostgreSQL NUMERIC storage.
- Inputs with excess fractional precision, exponent notation, non-finite values or out-of-range magnitudes are rejected instead of relying on binary floating-point comparisons.
- This improves arithmetic correctness but does not resolve missing broker-fill, open-position, derivatives-margin, FX, fees, slippage or account-authorization semantics. The reservation API remains disconnected from order execution; live remains blocked.

## Implementation update — 2026-12-14 (consumed exposure accounting)

- Corrected the portfolio exposure aggregate to include both `reserved` and `consumed` reservations. A reservation that has become an open position must continue counting against the portfolio cap; counting only pending reservations would incorrectly free exposure immediately after order acceptance.
- Added a regression test that seeds existing consumed exposure and verifies a new reservation is rejected when the combined notional exceeds the cap. Authoritative broker-fill reconciliation, reservation consumption lifecycle wiring and release on verified position closure remain unimplemented; this is a storage-layer invariant fix only.


## Implementation update — 2026-12-15 (reservation consumption transition)

- Added a transaction-scoped `consumePortfolioExposure` transition. It serializes on the portfolio advisory lock, locks the reservation row, and only converts an active reservation to consumed when broker-API evidence matches the reserved symbol, side and full quantity.
- The evidence record is persisted with the transition. Repeating the same broker-order/full-fill evidence is idempotent; conflicting evidence and partial fills fail closed.
- Added regression coverage for mismatch rejection, successful consumption, persisted consumed state and same-evidence replay.
- This is a storage primitive only. It does not fetch or cryptographically authenticate broker evidence, does not handle partial fills, and is not wired into order submission or position-closure reconciliation. Live execution remains blocked.


## Broker reconciliation transport hardening (2026-12-15)

- Pinned Upstox and Shoonya reconciliation clients to their exact HTTPS provider origins; custom hosts, alternate schemes, credentials, paths, query strings, and fragments are rejected before credentials can be sent.
- Disabled automatic redirects for both read-only reconciliation requests so broker credentials and order lookups cannot be silently redirected.
- Added regression coverage for hostile origins and redirect policy.
- This hardens the read-only evidence retrieval boundary; it does not enable order submission, authenticate evidence cryptographically, or qualify live trading.


## Implementation update — 2026-12-15 (bounded broker reconciliation responses)

- Upstox and Shoonya read-only reconciliation clients now prefer bounded text decoding and reject provider JSON bodies larger than 64 KiB before parsing.
- Shoonya order-book responses are additionally limited to 256 records.
- Regression coverage verifies oversized response text is rejected before the JSON parser fallback is called, and oversized Shoonya order books are rejected.
- This limits response parsing and memory amplification; it does not authenticate provider evidence cryptographically or enable order submission. Live execution remains blocked.


## Implementation update — 2026-12-15 (stream-bounded broker response parsing)

- Replaced post-buffering text/JSON parsing with a Fetch response-body reader that enforces a 64 KiB aggregate byte ceiling while consuming the stream, cancels on overflow, limits chunk count, and rejects malformed UTF-8/JSON.
- Removed the unbounded `response.json()` compatibility path. Injected broker transports must now provide a readable response stream, matching the production Fetch contract.
- Added a regression that verifies oversized provider streams are cancelled before additional content is accumulated. This still cannot prevent the HTTP runtime from allocating an individual incoming chunk before the application inspects it.


## Implementation update — 2026-12-15 (consumed exposure replay identity)

- Tightened the idempotent consumed-reservation path. It now validates the replay's symbol, side and full filled quantity against the locked reservation before considering a replay.
- A successful replay must match the stored evidence source, broker order ID, symbol, side, filled quantity, terminal full-fill status and provider-observed timestamp. Same order ID/status alone is no longer sufficient.
- Added regression tests for conflicting symbol, quantity and timestamp replays. These are rejected without changing the consumed reservation.
- This remains a PostgreSQL storage invariant, not broker authentication. The live execution release hold remains in place.

## Implementation audit clarification — 2026-12-15 (exposure lifecycle integration)

- Repository-wide code search found the PostgreSQL exposure reservation methods referenced only by their adapter tests and method definitions; no production order-intent or broker workflow calls reservePortfolioExposure, consumePortfolioExposure or releasePortfolioExposure.
- The reservation ledger is therefore a tested persistence primitive, not an enforced production exposure control. It is not linked to an order-intent ID or broker order lifecycle, and a generic release cannot prove that a corresponding broker order is terminal.
- Do not describe portfolio exposure as enforced and do not enable live execution on the strength of this primitive. Integration requires a durable order-to-reservation relationship, atomic lifecycle transitions, broker reconciliation for uncertain/open orders, and crash/replay tests. Existing live-mutation release holds remain in force.


## Implementation update — 2026-12-15 (order-intent terminal transition guard)

- Closed a persistence-boundary bypass: the generic order-intent update method previously accepted `accepted` and `rejected` with arbitrary response JSON, bypassing the evidence validation in `resolveOrderIntent()`.
- Generic updates now permit only the nonterminal `reconciliation_required` transition. Accepted/rejected outcomes must pass through the evidence-bound resolver, which reloads the persisted order and validates broker, order ID, symbol, side, quantity, status and timestamp before the conditional terminal update.
- Added regression coverage proving arbitrary terminal updates are rejected before SQL mutation while the reconciliation-required transition remains available.
- This protects the storage transition API; it does not authenticate broker responses cryptographically, integrate exposure reservations, or enable live execution.


## Implementation update — 2026-12-15 (fail-closed exposure release)

- Disabled the generic `releasePortfolioExposure` transition. A caller must not free portfolio capacity merely by knowing a reservation key while a broker order may still be open or its terminal state is unknown.
- Added a regression proving valid identifiers do not reach an `UPDATE` until durable order-intent linkage and terminal broker reconciliation exist.
- This is an intentional safety hold, not completed exposure lifecycle integration. A future release transition must verify the linked order intent and authoritative terminal broker evidence atomically. Live execution remains blocked.
