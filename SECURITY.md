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
