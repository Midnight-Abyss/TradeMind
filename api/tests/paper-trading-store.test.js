import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile, stat, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PaperTradingEngine } from "../paper-trading-engine.js";
import { loadPaperSnapshot, savePaperSnapshot } from "../paper-trading-store.js";

const NOW = Date.parse("2026-12-16T00:00:00.000Z");
const quote = (price) => ({
  symbol: "INFY", price, source: "curated-lab-fixture",
  timestamp: new Date(NOW).toISOString()
});
const makeEngine = () => new PaperTradingEngine({
  initialCash: 10000, feeRate: 0.01, slippageBps: 100, maxOrderNotional: 5000,
  maxQuoteAgeMs: 30000, clock: () => NOW,
  idFactory: (() => { let n = 0; return () => `persisted-order-${++n}`; })()
});

test("paper snapshot survives restart and preserves idempotency records", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-paper-"));
  const path = join(directory, "portfolio.json");
  try {
    const original = makeEngine();
    const request = { symbol: "INFY", side: "BUY", quantity: 2, idempotencyKey: "persisted-order-key-001" };
    const accepted = original.submitMarketOrder(request, quote(100));
    await savePaperSnapshot(original, path);

    const metadata = await stat(path);
    assert.equal(metadata.isFile(), true);
    if (process.platform !== "win32") assert.equal(metadata.mode & 0o077, 0);

    const restored = await loadPaperSnapshot(path, { clock: () => NOW });
    assert.deepEqual(restored.snapshot(), original.snapshot());
    const replay = restored.submitMarketOrder(request, quote(999));
    assert.deepEqual(replay, accepted);
    assert.equal(restored.snapshot().orders.length, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("paper snapshot loader rejects malformed and symlinked state", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-paper-invalid-"));
  const target = join(directory, "target.json");
  const link = join(directory, "link.json");
  try {
    await writeFile(target, "{not-json", { mode: 0o600 });
    await assert.rejects(loadPaperSnapshot(target), /Snapshot JSON is malformed/);
    if (process.platform !== "win32") {
      await symlink(target, link);
      await assert.rejects(loadPaperSnapshot(link));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("paper snapshot rejects ledger-inconsistent cash and position tampering", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-paper-tamper-"));
  const path = join(directory, "portfolio.json");
  try {
    const paper = makeEngine();
    paper.submitMarketOrder(
      { symbol: "INFY", side: "BUY", quantity: 1, idempotencyKey: "tamper-test-key-0001" },
      quote(100)
    );
    await savePaperSnapshot(paper, path);
    const { readFile } = await import("node:fs/promises");
    const snapshot = JSON.parse(await readFile(path, "utf8"));
    snapshot.cash += 10;
    await writeFile(path, JSON.stringify(snapshot), { mode: 0o600 });
    await assert.rejects(loadPaperSnapshot(path), /cash or realized P&L does not reconcile/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("concurrent atomic writers leave one complete, ledger-valid snapshot", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-paper-race-"));
  const path = join(directory, "portfolio.json");
  try {
    const left = makeEngine();
    left.submitMarketOrder(
      { symbol: "INFY", side: "BUY", quantity: 2, idempotencyKey: "concurrent-left-key-001" },
      quote(100)
    );
    const right = makeEngine();
    right.submitMarketOrder(
      { symbol: "INFY", side: "BUY", quantity: 3, idempotencyKey: "concurrent-right-key-001" },
      quote(120)
    );

    const [leftWrite, rightWrite] = await Promise.all([
      savePaperSnapshot(left, path),
      savePaperSnapshot(right, path)
    ]);
    assert.equal(leftWrite.path, rightWrite.path);

    const restored = await loadPaperSnapshot(path, { clock: () => NOW });
    const actual = restored.snapshot();
    const leftState = left.snapshot();
    const rightState = right.snapshot();
    assert.ok(
      JSON.stringify(actual) === JSON.stringify(leftState)
      || JSON.stringify(actual) === JSON.stringify(rightState),
      "final file must be exactly one complete writer snapshot"
    );
    assert.ok(actual.trades.length === 1);
    assert.ok([2, 3].includes(actual.positions.INFY.quantity));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("concurrent save with oversized state does not replace the last valid snapshot", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-paper-race-fail-"));
  const path = join(directory, "portfolio.json");
  try {
    const valid = makeEngine();
    valid.submitMarketOrder(
      { symbol: "INFY", side: "BUY", quantity: 1, idempotencyKey: "valid-baseline-key-001" },
      quote(100)
    );
    await savePaperSnapshot(valid, path);

    const oversized = makeEngine();
    oversized.orders = [{ payload: "x".repeat(5 * 1024 * 1024) }];
    await assert.rejects(savePaperSnapshot(oversized, path), /5 MiB/);

    const restored = await loadPaperSnapshot(path, { clock: () => NOW });
    assert.deepEqual(restored.snapshot(), valid.snapshot());
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("paper snapshot rejects idempotency results that diverge from the canonical trade", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-paper-idempotency-tamper-"));
  const path = join(directory, "portfolio.json");
  const key = "tampered-result-key-0001";
  try {
    const paper = makeEngine();
    paper.submitMarketOrder(
      { symbol: "INFY", side: "BUY", quantity: 1, idempotencyKey: key },
      quote(100)
    );
    await savePaperSnapshot(paper, path);
    const { readFile } = await import("node:fs/promises");
    const snapshot = JSON.parse(await readFile(path, "utf8"));
    snapshot.idempotency[key].result.order.fillPrice += 1;
    await writeFile(path, JSON.stringify(snapshot), { mode: 0o600 });
    await assert.rejects(
      loadPaperSnapshot(path, { clock: () => NOW }),
      /invalid idempotency record/
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("paper snapshot loader rejects oversized files before parsing", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rowan-paper-oversized-load-"));
  const path = join(directory, "oversized.json");
  try {
    await writeFile(path, "{}", { mode: 0o600 });
    await truncate(path, 5 * 1024 * 1024 + 1);
    await assert.rejects(
      loadPaperSnapshot(path),
      /Snapshot file type or size is invalid/
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
