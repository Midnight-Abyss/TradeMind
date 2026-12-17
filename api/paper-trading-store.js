/** Atomic, bounded persistence for the offline paper-trading simulator. */
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { open, rename, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { PaperTradingEngine, PaperTradingError } from "./paper-trading-engine.js";

const MAX_SNAPSHOT_BYTES = 5 * 1024 * 1024;

export async function savePaperSnapshot(engine, filePath) {
  if (!(engine instanceof PaperTradingEngine) || typeof filePath !== "string" || !filePath.trim()) {
    throw new PaperTradingError("A paper engine and destination path are required", "PAPER_SNAPSHOT_INVALID");
  }
  const target = resolve(filePath);
  const temporary = `${target}.tmp-${randomUUID()}`;
  const bytes = Buffer.from(`${JSON.stringify(engine.snapshot())}\n`, "utf8");
  if (bytes.length > MAX_SNAPSHOT_BYTES) {
    throw new PaperTradingError("Paper snapshot exceeds the 5 MiB persistence limit", "PAPER_SNAPSHOT_TOO_LARGE");
  }

  return enqueueWrite(target, async () => {
    let file;
    try {
      file = await open(temporary, "wx", 0o600);
      await file.writeFile(bytes);
      await file.sync();
      await file.close();
      file = undefined;
      await renameWithRetry(temporary, target);

      // Persist the directory entry as well as the file contents on POSIX.
      if (process.platform !== "win32") {
        const directory = await open(dirname(target), "r");
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
      }
      return { path: target, bytes: bytes.length };
    } catch (error) {
      if (file) await file.close().catch(() => {});
      await unlink(temporary).catch(() => {});
      throw error;
    }
  });
}

const writeQueues = new Map();

/** Serialize snapshot writes per destination so in-process writers cannot race the rename. */
function enqueueWrite(target, task) {
  const previous = writeQueues.get(target) ?? Promise.resolve();
  const run = previous.then(task, task);
  const settled = run.then(() => {}, () => {});
  writeQueues.set(target, settled);
  settled.then(() => {
    if (writeQueues.get(target) === settled) writeQueues.delete(target);
  });
  return run;
}

const RENAME_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

/** Windows can transiently lock the destination (AV, indexers); retry a bounded number of times. */
async function renameWithRetry(source, destination, attempts = process.platform === "win32" ? 10 : 1) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(source, destination);
      return;
    } catch (error) {
      if (attempt >= attempts || !RENAME_RETRY_CODES.has(error.code)) throw error;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 10 * attempt));
    }
  }
}

export async function loadPaperSnapshot(filePath, engineOptions = {}) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw new PaperTradingError("A snapshot path is required", "PAPER_SNAPSHOT_INVALID");
  }
  const target = resolve(filePath);
  let file;
  try {
    file = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const metadata = await file.stat();
    if (!metadata.isFile() || metadata.size < 2 || metadata.size > MAX_SNAPSHOT_BYTES) {
      throw new PaperTradingError("Snapshot file type or size is invalid", "PAPER_SNAPSHOT_INVALID");
    }
    const raw = await file.readFile("utf8");
    let snapshot;
    try {
      snapshot = JSON.parse(raw);
    } catch {
      throw new PaperTradingError("Snapshot JSON is malformed", "PAPER_SNAPSHOT_INVALID");
    }
    return PaperTradingEngine.fromSnapshot(snapshot, engineOptions);
  } finally {
    if (file) await file.close();
  }
}
