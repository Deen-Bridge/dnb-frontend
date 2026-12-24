import crypto from "node:crypto";
import path from "node:path";
import { TIERS } from "../auth/admin-tiers";
import { authenticateAdminOperator } from "./emergency-broadcast-auth";
import {
  ControlPlaneError,
  createFileBroadcastStore,
  MAX_BODY_LENGTH,
  MAX_STALE_ALERT_AGE_SECONDS,
  MAX_TITLE_LENGTH,
  PUBLIC_ALERT_CACHE_CONTROL,
  VALID_AREA_IDS,
  VALID_TEMPLATES,
} from "./emergency-broadcast-store";

const INCIDENT_PRECEDENCE = Object.freeze({ outage: 1, security: 2 });
const subscribers = new Set();

export function toPublicBroadcast(record) {
  if (!record) return null;
  return {
    id: record.id,
    version: record.version,
    template: record.template,
    title: record.title,
    body: record.body,
    etaAt: record.etaAt ?? null,
    affectedAreas: [...record.affectedAreas],
    sentAt: record.sentAt,
  };
}

function sanitizeText(value) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim();
}

export function validateBroadcastInput(payload, nowMs = Date.now()) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new ControlPlaneError(400, "INVALID_PAYLOAD", "Broadcast payload must be a JSON object");
  }
  const template = typeof payload.template === "string" ? payload.template.trim() : "";
  if (!Object.prototype.hasOwnProperty.call(VALID_TEMPLATES, template)) {
    throw new ControlPlaneError(400, "INVALID_TEMPLATE", "Template must be 'outage' or 'security'");
  }
  const title = sanitizeText(payload.title);
  if (!title || title.length > MAX_TITLE_LENGTH) {
    throw new ControlPlaneError(400, "INVALID_TITLE", `Title is required (max ${MAX_TITLE_LENGTH} chars)`);
  }
  const body = sanitizeText(payload.body);
  if (!body || body.length > MAX_BODY_LENGTH) {
    throw new ControlPlaneError(400, "INVALID_BODY", `Body is required (max ${MAX_BODY_LENGTH} chars)`);
  }
  if (!Array.isArray(payload.affectedAreas) || payload.affectedAreas.length === 0) {
    throw new ControlPlaneError(400, "INVALID_AREAS", "Select at least one valid affected area");
  }
  const dedupedAreas = [...new Set(payload.affectedAreas)];
  if (dedupedAreas.some((area) => typeof area !== "string" || !VALID_AREA_IDS.includes(area))) {
    throw new ControlPlaneError(400, "UNKNOWN_AREA", "Affected areas contain an unsupported area id");
  }
  let etaAt = null;
  if (payload.etaAt !== null && payload.etaAt !== undefined && payload.etaAt !== "") {
    const parsedEta = Date.parse(String(payload.etaAt));
    if (Number.isNaN(parsedEta) || parsedEta <= nowMs) {
      throw new ControlPlaneError(400, "INVALID_ETA", "ETA must be a valid future ISO-8601 timestamp");
    }
    etaAt = new Date(parsedEta).toISOString();
  }
  let expiresAt = null;
  if (payload.expiresAt !== null && payload.expiresAt !== undefined && payload.expiresAt !== "") {
    const parsedExp = Date.parse(String(payload.expiresAt));
    if (Number.isNaN(parsedExp) || parsedExp <= nowMs) {
      throw new ControlPlaneError(400, "INVALID_EXPIRY", "expiresAt must be a valid future ISO-8601 timestamp");
    }
    expiresAt = new Date(parsedExp).toISOString();
  }
  return { template, title, body, affectedAreas: dedupedAreas, etaAt, expiresAt };
}

function isExpired(active, nowMs) {
  if (!active || !active.expiresAt) return false;
  const exp = Date.parse(active.expiresAt);
  return !Number.isNaN(exp) && exp <= nowMs;
}

function getCorrelationId(request) {
  const fromHeader = request?.headers?.get?.("x-correlation-id") || "";
  const cleaned = sanitizeText(fromHeader).slice(0, 128);
  return cleaned || `corr_${crypto.randomUUID()}`;
}

function parseExpectedVersion(request, bodyOrQuery = {}) {
  const raw =
    bodyOrQuery.expectedVersion ??
    request?.headers?.get?.("x-expected-version") ??
    request?.headers?.get?.("if-match") ??
    null;
  if (raw === null || raw === undefined || raw === "") return null;
  const cleaned = String(raw).replace(/^W\//, "").replace(/^"|"$/g, "").replace(/^eb-v/, "");
  const parsed = Number(cleaned);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new ControlPlaneError(400, "INVALID_VERSION", "expectedVersion must be a non-negative integer");
  }
  return parsed;
}

export function subscribeEmergencyStream(listener) {
  subscribers.add(listener);
  return () => subscribers.delete(listener);
}

function notifySubscribers(event) {
  for (const listener of subscribers) {
    try {
      listener(event);
    } catch {
      // Isolate individual SSE stream listeners.
    }
  }
}

export function resolveDefaultStore() {
  const configured = process.env.EMERGENCY_BROADCAST_STORE_PATH;
  if (configured && configured.trim()) {
    return createFileBroadcastStore(configured.trim());
  }
  if (process.env.NODE_ENV === "production") {
    throw new ControlPlaneError(
      503,
      "CONTROL_PLANE_UNAVAILABLE",
      "Emergency broadcast durable store is not configured in production"
    );
  }
  return createFileBroadcastStore(path.resolve(process.cwd(), ".data", "emergency-broadcast.json"));
}

async function persistFailureAudit(store, auditSink, details) {
  try {
    const state = await store.readState();
    const record = Object.freeze({
      id: `aud_${crypto.randomUUID()}`,
      ...details,
      outcome: "failure",
    });
    const nextState = { ...state, auditLog: [...state.auditLog, record] };
    if (auditSink) await auditSink(record);
    await store.writeState(nextState);
  } catch {
    // Preserve the primary failure error when the provider itself is down.
  }
}

export function createEmergencyBroadcastControlPlane(options = {}) {
  const now = options.now ?? (() => Date.now());
  const getStore = () => options.store ?? resolveDefaultStore();
  const auditSink = options.auditSink ?? null;

  async function getActive() {
    const store = getStore();
    const nowMs = now();
    const state = await store.readState();
    let active = state.active;
    if (active && isExpired(active, nowMs)) {
      const nextVersion = state.version + 1;
      const expiredIso = new Date(nowMs).toISOString();
      const historyEntry = Object.freeze({
        eventId: `evt_${crypto.randomUUID()}`,
        type: "expired",
        alertId: active.id,
        version: nextVersion,
        timestamp: expiredIso,
        snapshot: { ...active, status: "expired", expiredAt: expiredIso },
      });
      await store.writeState({
        ...state,
        active: null,
        version: nextVersion,
        history: [...state.history, historyEntry],
      });
      active = null;
      return {
        available: true,
        broadcast: null,
        version: nextVersion,
        etag: `"eb-v${nextVersion}"`,
        cacheControl: PUBLIC_ALERT_CACHE_CONTROL,
        maxStaleAgeSeconds: MAX_STALE_ALERT_AGE_SECONDS,
      };
    }
    return {
      available: true,
      broadcast: toPublicBroadcast(active),
      version: state.version,
      etag: `"eb-v${state.version}"`,
      cacheControl: PUBLIC_ALERT_CACHE_CONTROL,
      maxStaleAgeSeconds: MAX_STALE_ALERT_AGE_SECONDS,
    };
  }

  async function publish(request, payload) {
    const store = getStore();
    const correlationId = getCorrelationId(request);
    const nowMs = now();
    const nowIso = new Date(nowMs).toISOString();
    let actor = null;

    try {
      actor = authenticateAdminOperator(request, { authSecret: options.authSecret, now });
      const validated = validateBroadcastInput(payload, nowMs);
      const idempotencyKey = sanitizeText(request?.headers?.get?.("idempotency-key") || "");
      const expectedVersion = parseExpectedVersion(request, payload);
      const state = await store.readState();
      const active = state.active && !isExpired(state.active, nowMs) ? state.active : null;

      if (idempotencyKey && state.idempotency[idempotencyKey]) {
        const prev = state.idempotency[idempotencyKey];
        if (active && active.id === prev.alertId) {
          return {
            broadcast: toPublicBroadcast(active),
            version: state.version,
            correlationId,
            action: "replayed",
            replayed: true,
          };
        }
      }

      if (active) {
        if (!payload.replaceActive) {
          throw new ControlPlaneError(
            409,
            "ACTIVE_ALERT_EXISTS",
            "An emergency alert is already active; pass replaceActive with expectedVersion to replace it"
          );
        }
        if (expectedVersion !== null && expectedVersion !== active.version) {
          throw new ControlPlaneError(
            409,
            "STALE_VERSION",
            `Expected active alert version ${expectedVersion}, found ${active.version}`
          );
        }
        if (
          INCIDENT_PRECEDENCE[active.template] > INCIDENT_PRECEDENCE[validated.template] &&
          actor.tier !== TIERS.SUPER_ADMIN
        ) {
          throw new ControlPlaneError(
            403,
            "SUPER_ADMIN_REQUIRED",
            "Super-admin authorization is required to downgrade an active security alert"
          );
        }
      }

      const nextVersion = state.version + 1;
      const actionType = active ? "replace" : "send";
      const nextAlert = Object.freeze({
        id: `inc_${crypto.randomUUID()}`,
        version: nextVersion,
        status: "active",
        ...validated,
        sentAt: nowIso,
        updatedAt: nowIso,
        actor: { id: actor.id, role: actor.role, tier: actor.tier },
        correlationId,
      });

      const historyEntries = [...state.history];
      if (active) {
        historyEntries.push(
          Object.freeze({
            eventId: `evt_${crypto.randomUUID()}`,
            type: "superseded",
            alertId: active.id,
            replacedById: nextAlert.id,
            version: nextVersion,
            actor: { id: actor.id, tier: actor.tier },
            correlationId,
            timestamp: nowIso,
            snapshot: { ...active, status: "superseded", supersededAt: nowIso },
          })
        );
      }
      historyEntries.push(
        Object.freeze({
          eventId: `evt_${crypto.randomUUID()}`,
          type: "created",
          alertId: nextAlert.id,
          version: nextVersion,
          actor: { id: actor.id, tier: actor.tier },
          correlationId,
          timestamp: nowIso,
          snapshot: nextAlert,
        })
      );

      const auditRecord = Object.freeze({
        id: `aud_${crypto.randomUUID()}`,
        correlationId,
        action: `broadcast.emergency.${actionType}`,
        outcome: "success",
        actorId: actor.id,
        actorTier: actor.tier,
        alertId: nextAlert.id,
        previousAlertId: active?.id ?? null,
        version: nextVersion,
        timestamp: nowIso,
      });

      if (auditSink) {
        try {
          await auditSink(auditRecord);
        } catch {
          throw new ControlPlaneError(503, "AUDIT_PERSISTENCE_FAILED", "Failed to persist audit record");
        }
      }

      const nextIdempotency = { ...state.idempotency };
      if (idempotencyKey) {
        nextIdempotency[idempotencyKey] = { alertId: nextAlert.id, version: nextVersion, sentAt: nowIso };
      }

      await store.writeState({
        active: nextAlert,
        version: nextVersion,
        history: historyEntries,
        auditLog: [...state.auditLog, auditRecord],
        idempotency: nextIdempotency,
      });

      const publicBroadcast = toPublicBroadcast(nextAlert);
      notifySubscribers({ action: actionType, broadcast: publicBroadcast, version: nextVersion });
      return {
        broadcast: publicBroadcast,
        version: nextVersion,
        correlationId,
        action: actionType,
        replayed: false,
      };
    } catch (err) {
      await persistFailureAudit(store, auditSink, {
        correlationId,
        action: "broadcast.emergency.send",
        actorId: actor?.id ?? null,
        actorTier: actor?.tier ?? null,
        code: err instanceof ControlPlaneError ? err.code : "INTERNAL_ERROR",
        reason: err?.message || "Send failed",
        timestamp: nowIso,
      });
      throw err;
    }
  }

  async function clear(request, body = {}) {
    const store = getStore();
    const correlationId = getCorrelationId(request);
    const nowMs = now();
    const nowIso = new Date(nowMs).toISOString();
    let actor = null;

    try {
      actor = authenticateAdminOperator(request, { authSecret: options.authSecret, now });
      const expectedVersion = parseExpectedVersion(request, body);
      const expectedId = body?.expectedId ? sanitizeText(String(body.expectedId)) : null;
      const state = await store.readState();
      const active = state.active && !isExpired(state.active, nowMs) ? state.active : null;

      if (!active) {
        throw new ControlPlaneError(409, "NO_ACTIVE_ALERT", "No active emergency alert to clear");
      }
      if (expectedVersion !== null && expectedVersion !== active.version) {
        throw new ControlPlaneError(
          409,
          "STALE_VERSION",
          `Stale clear rejected: expected version ${expectedVersion}, active version is ${active.version}`
        );
      }
      if (expectedId && expectedId !== active.id) {
        throw new ControlPlaneError(
          409,
          "STALE_ALERT_ID",
          `Stale clear rejected: expected alert ${expectedId}, active alert is ${active.id}`
        );
      }

      const nextVersion = state.version + 1;
      const historyEntry = Object.freeze({
        eventId: `evt_${crypto.randomUUID()}`,
        type: "cleared",
        alertId: active.id,
        version: nextVersion,
        actor: { id: actor.id, tier: actor.tier },
        correlationId,
        timestamp: nowIso,
        snapshot: { ...active, status: "cleared", clearedAt: nowIso },
      });
      const auditRecord = Object.freeze({
        id: `aud_${crypto.randomUUID()}`,
        correlationId,
        action: "broadcast.emergency.clear",
        outcome: "success",
        actorId: actor.id,
        actorTier: actor.tier,
        alertId: active.id,
        version: nextVersion,
        timestamp: nowIso,
      });

      if (auditSink) {
        try {
          await auditSink(auditRecord);
        } catch {
          throw new ControlPlaneError(503, "AUDIT_PERSISTENCE_FAILED", "Failed to persist audit record");
        }
      }

      await store.writeState({
        ...state,
        active: null,
        version: nextVersion,
        history: [...state.history, historyEntry],
        auditLog: [...state.auditLog, auditRecord],
      });

      notifySubscribers({ action: "clear", broadcast: null, version: nextVersion });
      return { broadcast: null, version: nextVersion, correlationId };
    } catch (err) {
      await persistFailureAudit(store, auditSink, {
        correlationId,
        action: "broadcast.emergency.clear",
        actorId: actor?.id ?? null,
        actorTier: actor?.tier ?? null,
        code: err instanceof ControlPlaneError ? err.code : "INTERNAL_ERROR",
        reason: err?.message || "Clear failed",
        timestamp: nowIso,
      });
      throw err;
    }
  }

  async function getHistory(request) {
    const store = getStore();
    authenticateAdminOperator(request, { authSecret: options.authSecret, now });
    const state = await store.readState();
    return {
      active: state.active,
      version: state.version,
      history: state.history,
      auditLog: state.auditLog,
    };
  }

  return {
    getActive,
    publish,
    clear,
    getHistory,
  };
}

export const defaultEmergencyControlPlane = createEmergencyBroadcastControlPlane();
export { ControlPlaneError };
