# TradeMind Security and Trading Safety

## Safe defaults

- The Dhan adapter defaults to sandbox mode.
- Live order submission is rejected unless both `TRADEMIND_ENABLE_LIVE_TRADING=true` and `TRADEMIND_LIVE_TRADING_ACK=I_UNDERSTAND_LIVE_ORDERS` are explicitly configured.
- The HTTP live-execution route additionally requires a server-side `TRADEMIND_API_TOKEN`, `TRADE_EXECUTION_ENABLED=true`, and `TRADE_EXECUTION_MODE=live`.
- Broker credentials must remain server-side and must never be placed in browser bundles, source files, screenshots, logs, or committed environment files.

## Credential response

If any broker token has ever been committed to this public repository, treat it as compromised even if the value is later redacted from the current README. Revoke and rotate it with the broker, then review repository history and deployment logs. Removing a value from the current file does not remove it from Git history.

## Before enabling live execution

1. Verify the broker account is the intended account and use sandbox first.
2. Enforce per-order notional, quantity, daily loss, open-position and instrument allowlists on the server.
3. Use idempotency keys and persist order intent, broker response and reconciliation evidence.
4. Require explicit operator approval for any live-mode transition.
5. Confirm market hours, exchange/product type, tick size and order validity against the broker's current API contract.
6. Run a paper-trading soak test and compare simulated fills with broker sandbox responses.

This project is a software prototype, not a recommendation to trade. Live execution can lose capital.


## Broker execution controls

- Dhan defaults to sandbox routing. The standalone Dhan router requires `TRADEMIND_API_TOKEN` and server-side `DHAN_CLIENT_ID` / `DHAN_ACCESS_TOKEN`; client-supplied broker credentials are ignored.
- Live order placement, modification and cancellation require all four settings: `TRADE_EXECUTION_ENABLED=true`, `TRADE_EXECUTION_MODE=live`, `TRADEMIND_ENABLE_LIVE_TRADING=true`, and `TRADEMIND_LIVE_TRADING_ACK=I_UNDERSTAND_LIVE_ORDERS`.
- `MAX_ORDER_QTY` defaults to one and is capped at 100; `MAX_ORDER_NOTIONAL` defaults to 5,000 account-currency units. Live orders must be LIMIT orders with a positive limit price until trusted market-price exposure checks exist.
- `TRADE_KILL_SWITCH=true` blocks new orders and modifications. Per-position, daily-loss, open-order and instrument exposure limits plus broker reconciliation remain P1 work.
- CI must never enable live execution or send orders to a broker.


## Generic broker route status

- The generic /api/trade/execute route is deliberately fail-closed for Upstox and Shoonya. These brokers do not share a verified generic /v2/orders contract.
- Until broker-specific submit, order-book lookup and authoritative reconciliation adapters exist, the route returns HTTP 503 with executionSubmitted: false and makes no broker network request.
- The dedicated Dhan router remains separate. Do not interpret generic route rejection as a broker rejection or as a persisted order intent.
