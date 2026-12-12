# TradeMind Upgrade Roadmap

## Objective
Separate market research, paper simulation and broker execution. Protect credentials and capital before adding more strategies or agents.

## Priority map (each tier ordered easiest → hardest)

### P0 — Execution safety
1. Default Dhan integration to sandbox. **Done.**
2. Require explicit live-trading enablement plus acknowledgement at the adapter boundary. **Done.**
3. Keep HTTP live execution behind server-side authentication and explicit live-mode flags. **Existing gate retained.**
4. Revoke and rotate any broker credential that was ever committed; redacting the current README does not erase Git history. **Operator action required.**
5. Never expose broker credentials through browser bundles, logs or API responses.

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
