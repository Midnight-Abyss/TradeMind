import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile, stat } from "node:fs/promises";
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
