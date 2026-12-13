# Cloud experiment map

## P0 — Persistence portability
- Easy: document PostgreSQL-compatible providers and test against local PostgreSQL.
- Easy: isolate broker, market-data and vector-provider contracts.
- Medium: run the existing Postgres adapter against Neon or Supabase staging; validate migrations, pooling, transactions and advisory locks.
- Hard: Aurora PostgreSQL failover, backup/restore and load tests.

## P1 — Async reconciliation
- Easy: durable reconciliation envelope with account scope, broker correlation and idempotency key.
- Medium: SQS FIFO + Lambda or EventBridge Scheduler for read-only reconciliation; DLQ and replay controls.
- Hard: authoritative fills, positions, exposure and daily-loss accounting under duplicate/out-of-order events.

## P2 — Alternatives
Neon/Supabase staging vs Aurora/RDS production; SQS/EventBridge vs Upstash QStash/Cloudflare Queues; Bedrock vs OpenRouter/local Ollama for advisory models only.

## Non-absolute path
Persistence portability can proceed independently of queues. Keep broker reconciliation read-only until fill/position semantics and risk controls are complete. No live orders or credentials in CI.

## Acceptance
Idempotent jobs, transaction semantics, account isolation, provider parity tests, no implicit live trading.