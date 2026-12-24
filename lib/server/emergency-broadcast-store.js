import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export const VALID_TEMPLATES = Object.freeze({
  outage: "Platform outage",
  security: "Security notice",
});

export const VALID_AREA_IDS = Object.freeze([
  "courses",
  "payments",
  "community",
  "ai",
  "library",
]);

export const PUBLIC_ALERT_CACHE_CONTROL =
  "public, max-age=0, s-maxage=5, stale-while-revalidate=10";
export const MAX_STALE_ALERT_AGE_SECONDS = 15;
export const MAX_TITLE_LENGTH = 140;
export const MAX_BODY_LENGTH = 1000;

export class ControlPlaneError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "ControlPlaneError";
    this.status = status;
    this.code = code;
  }
}

export function createFileBroadcastStore(filePath) {
  let writeChain = Promise.resolve();

  const emptyState = () => ({
    active: null,
    version: 0,
    history: [],
    auditLog: [],
    idempotency: {},
  });

  async function readState() {
    try {
      const raw = await fs.readFile(filePath, "utf8");
      const parsed = JSON.parse(raw);
      return {
        active: parsed.active ?? null,
        version: Number.isInteger(parsed.version) ? parsed.version : 0,
        history: Array.isArray(parsed.history) ? parsed.history : [],
        auditLog: Array.isArray(parsed.auditLog) ? parsed.auditLog : [],
        idempotency: parsed.idempotency && typeof parsed.idempotency === "object" ? parsed.idempotency : {},
      };
    } catch (err) {
      if (err && err.code === "ENOENT") return emptyState();
      throw new ControlPlaneError(503, "STORAGE_READ_FAILED", "Durable emergency store read failed");
    }
  }

  async function writeState(nextState) {
    const task = writeChain.then(async () => {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
      await fs.writeFile(tmpPath, JSON.stringify(nextState, null, 2), "utf8");
      await fs.rename(tmpPath, filePath);
    });
    writeChain = task.catch(() => undefined);
    try {
      await task;
    } catch {
      throw new ControlPlaneError(503, "STORAGE_WRITE_FAILED", "Durable emergency store write failed");
    }
  }

  return { readState, writeState };
}
