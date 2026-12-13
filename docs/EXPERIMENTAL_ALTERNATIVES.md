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

## AWS emerging capability to evaluate

- **Aurora DSQL (Mumbai):** AWS announced single-Region availability in ap-south-1 and later multi-Region cluster support in Mumbai/Singapore. Treat this as a separate compatibility experiment, not a drop-in replacement for the current PostgreSQL adapter. Validate migration support, transaction semantics, advisory-lock usage, isolation and broker reservation invariants before considering it for trading state. See https://aws.amazon.com/about-aws/whats-new/2026/05/amazon-aurora-dsql-five-additional-aws-regions/ and https://aws.amazon.com/about-aws/whats-new/2026/07/amazon-aurora-dsql-adds-multi-region-clusters-four-more-regions/.


- **Lambda Durable Functions** are available in ap-south-1 and are a code-first option for checkpointed, retryable reconciliation orchestration. Compare them with Step Functions for multi-service workflows; keep the broker reconciliation worker read-only and the durable PostgreSQL reservation state authoritative. https://aws.amazon.com/about-aws/whats-new/2025/12/lambda-durable-functions-14-additional-regions/.
