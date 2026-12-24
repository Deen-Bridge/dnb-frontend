import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ControlPlaneError,
  createEmergencyBroadcastControlPlane,
} from "@/lib/server/emergency-broadcast-control-plane";
import { createFileBroadcastStore } from "@/lib/server/emergency-broadcast-store";

const AUTH_SECRET = "test-emergency-control-plane-hmac-secret-32b";

function mintJwt(claims, secret = AUTH_SECRET) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${sig}`;
}

function makeRequest({ token, headers = {} } = {}) {
  const map = new Map(
    Object.entries({
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    }).map(([k, v]) => [k.toLowerCase(), String(v)])
  );
  return {
    headers: {
      get(name) {
        return map.get(String(name).toLowerCase()) ?? null;
      },
    },
  };
}

describe("durable emergency broadcast control plane (#750)", () => {
  let tmpDir;
  let storeFile;
  let currentTimeMs;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "dnb-emergency-"));
    storeFile = path.join(tmpDir, "emergency-state.json");
    currentTimeMs = Date.parse("2026-12-24T12:00:00.000Z");
  });

  afterEach(async () => {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  const adminToken = (overrides = {}) =>
    mintJwt({
      sub: "admin-42",
      role: "admin",
      tier: "staff",
      email: "internal-ops@deenbridge.example",
      exp: Math.floor((currentTimeMs + 3600_000) / 1000),
      ...overrides,
    });

  it("persists active alerts across reloads & separate instances and minimizes public payload", async () => {
    const auditEvents = [];
    const instanceA = createEmergencyBroadcastControlPlane({
      store: createFileBroadcastStore(storeFile),
      authSecret: AUTH_SECRET,
      now: () => currentTimeMs,
      auditSink: async (evt) => {
        auditEvents.push(evt);
      },
    });
    const instanceB = createEmergencyBroadcastControlPlane({
      store: createFileBroadcastStore(storeFile),
      authSecret: AUTH_SECRET,
      now: () => currentTimeMs,
    });

    const sent = await instanceA.publish(
      makeRequest({
        token: adminToken(),
        headers: { "x-correlation-id": "corr-inc-001", "idempotency-key": "idem-001" },
      }),
      {
        template: "outage",
        title: "Core RPC outage",
        body: "Course enrollment is degraded while we failover.",
        etaAt: "2026-12-24T13:30:00.000Z",
        affectedAreas: ["courses", "payments", "courses"],
      }
    );

    expect(sent.version).toBe(1);
    expect(sent.correlationId).toBe("corr-inc-001");
    expect(sent.broadcast.affectedAreas).toEqual(["courses", "payments"]);
    expect(sent.broadcast).not.toHaveProperty("actor");
    expect(sent.broadcast).not.toHaveProperty("correlationId");

    // Instance B (simulating a separate worker / reload) sees the same active alert
    const publicRead = await instanceB.getActive();
    expect(publicRead.broadcast).toEqual(sent.broadcast);
    expect(publicRead.cacheControl).toContain("stale-while-revalidate");
    expect(JSON.stringify(publicRead.broadcast)).not.toContain("admin-42");
    expect(JSON.stringify(publicRead.broadcast)).not.toContain("internal-ops");

    // Idempotent replay returns existing active alert without creating a second record
    const replayed = await instanceA.publish(
      makeRequest({ token: adminToken(), headers: { "idempotency-key": "idem-001" } }),
      {
        template: "outage",
        title: "Core RPC outage",
        body: "Course enrollment is degraded while we failover.",
        affectedAreas: ["courses"],
      }
    );
    expect(replayed.replayed).toBe(true);
    expect(replayed.broadcast.id).toBe(sent.broadcast.id);
    expect(auditEvents).toHaveLength(1);
    expect(auditEvents[0]).toMatchObject({
      correlationId: "corr-inc-001",
      action: "broadcast.emergency.send",
      outcome: "success",
      actorId: "admin-42",
    });
  });

  it("rejects unauthenticated, forged, expired, and non-admin mutation attempts and audits failures", async () => {
    const plane = createEmergencyBroadcastControlPlane({
      store: createFileBroadcastStore(storeFile),
      authSecret: AUTH_SECRET,
      now: () => currentTimeMs,
    });
    const validBody = {
      template: "security",
      title: "Security review",
      body: "Payments paused temporarily.",
      affectedAreas: ["payments"],
    };

    await expect(plane.publish(makeRequest(), validBody)).rejects.toMatchObject({
      status: 401,
      code: "UNAUTHENTICATED",
    });
    await expect(
      plane.publish(makeRequest({ token: mintJwt({ sub: "a1", role: "admin" }, "wrong-secret") }), validBody)
    ).rejects.toMatchObject({ status: 401, code: "INVALID_SIGNATURE" });
    await expect(
      plane.publish(makeRequest({ token: adminToken({ role: "student" }) }), validBody)
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    await expect(
      plane.publish(
        makeRequest({ token: adminToken({ exp: Math.floor((currentTimeMs - 1000) / 1000) }) }),
        validBody
      )
    ).rejects.toMatchObject({ status: 401, code: "TOKEN_EXPIRED" });

    const history = await plane.getHistory(makeRequest({ token: adminToken() }));
    expect(history.auditLog.filter((a) => a.outcome === "failure")).toHaveLength(4);
  });

  it("prevents accidental duplicate active alerts, enforces precedence on replace, and rejects stale clears", async () => {
    const plane = createEmergencyBroadcastControlPlane({
      store: createFileBroadcastStore(storeFile),
      authSecret: AUTH_SECRET,
      now: () => currentTimeMs,
    });

    const first = await plane.publish(
      makeRequest({ token: adminToken({ tier: "super_admin" }) }),
      {
        template: "security",
        title: "Security event",
        body: "Investigating suspicious wallet activity.",
        affectedAreas: ["payments"],
      }
    );

    // Duplicate send without replaceActive is rejected with 409
    await expect(
      plane.publish(makeRequest({ token: adminToken() }), {
        template: "outage",
        title: "Second alert",
        body: "Duplicate attempt",
        affectedAreas: ["courses"],
      })
    ).rejects.toMatchObject({ status: 409, code: "ACTIVE_ALERT_EXISTS" });

    // Staff admin cannot downgrade a live security alert to an outage alert
    await expect(
      plane.publish(makeRequest({ token: adminToken({ tier: "staff" }) }), {
        template: "outage",
        title: "Downgrade attempt",
        body: "Staff downgrade",
        affectedAreas: ["courses"],
        replaceActive: true,
        expectedVersion: first.version,
      })
    ).rejects.toMatchObject({ status: 403, code: "SUPER_ADMIN_REQUIRED" });

    // Super-admin can replace with matching expectedVersion
    const replaced = await plane.publish(
      makeRequest({ token: adminToken({ tier: "super_admin" }) }),
      {
        template: "outage",
        title: "Post-security maintenance",
        body: "Final recovery checks running.",
        affectedAreas: ["courses"],
        replaceActive: true,
        expectedVersion: first.version,
      }
    );
    expect(replaced.version).toBe(2);

    // Stale clear using version 1 or old alert ID is rejected with 409
    await expect(
      plane.clear(makeRequest({ token: adminToken(), headers: { "if-match": '"eb-v1"' } }))
    ).rejects.toMatchObject({ status: 409, code: "STALE_VERSION" });
    await expect(
      plane.clear(makeRequest({ token: adminToken() }), { expectedId: first.broadcast.id })
    ).rejects.toMatchObject({ status: 409, code: "STALE_ALERT_ID" });

    // Matching version clear succeeds and records immutable history
    const cleared = await plane.clear(
      makeRequest({ token: adminToken(), headers: { "if-match": `"eb-v${replaced.version}"` } })
    );
    expect(cleared.broadcast).toBeNull();
    expect(cleared.version).toBe(3);

    // Clearing again when no active alert exists returns 409
    await expect(plane.clear(makeRequest({ token: adminToken() }))).rejects.toMatchObject({
      status: 409,
      code: "NO_ACTIVE_ALERT",
    });

    const history = await plane.getHistory(makeRequest({ token: adminToken() }));
    expect(history.history.map((h) => h.type)).toEqual(["created", "superseded", "created", "cleared"]);
  });

  it("automatically expires alerts past expiresAt and rejects malformed inputs", async () => {
    const plane = createEmergencyBroadcastControlPlane({
      store: createFileBroadcastStore(storeFile),
      authSecret: AUTH_SECRET,
      now: () => currentTimeMs,
    });

    await expect(
      plane.publish(makeRequest({ token: adminToken() }), {
        template: "unknown",
        title: "Bad template",
        body: "Body",
        affectedAreas: ["courses"],
      })
    ).rejects.toMatchObject({ status: 400, code: "INVALID_TEMPLATE" });

    await expect(
      plane.publish(makeRequest({ token: adminToken() }), {
        template: "outage",
        title: "Past ETA",
        body: "Body",
        etaAt: "2026-12-24T11:00:00.000Z",
        affectedAreas: ["courses"],
      })
    ).rejects.toMatchObject({ status: 400, code: "INVALID_ETA" });

    await expect(
      plane.publish(makeRequest({ token: adminToken() }), {
        template: "outage",
        title: "Bad area",
        body: "Body",
        affectedAreas: ["nonexistent-area"],
      })
    ).rejects.toMatchObject({ status: 400, code: "UNKNOWN_AREA" });

    await plane.publish(makeRequest({ token: adminToken() }), {
      template: "outage",
      title: "Short lived",
      body: "Auto-expiring alert.",
      expiresAt: "2026-12-24T12:05:00.000Z",
      affectedAreas: ["ai"],
    });
    expect((await plane.getActive()).broadcast).not.toBeNull();

    currentTimeMs = Date.parse("2026-12-24T12:06:00.000Z");
    const afterExpiry = await plane.getActive();
    expect(afterExpiry.broadcast).toBeNull();
  });

  it("fails closed on storage provider outage, audit sink failure, or unconfigured production store", async () => {
    const brokenStore = {
      async readState() {
        throw new ControlPlaneError(503, "STORAGE_READ_FAILED", "Provider down");
      },
      async writeState() {
        throw new ControlPlaneError(503, "STORAGE_WRITE_FAILED", "Provider down");
      },
    };
    const outagePlane = createEmergencyBroadcastControlPlane({
      store: brokenStore,
      authSecret: AUTH_SECRET,
      now: () => currentTimeMs,
    });
    await expect(outagePlane.getActive()).rejects.toMatchObject({ status: 503 });

    const failingAuditPlane = createEmergencyBroadcastControlPlane({
      store: createFileBroadcastStore(storeFile),
      authSecret: AUTH_SECRET,
      now: () => currentTimeMs,
      auditSink: async () => {
        throw new Error("audit sink unreachable");
      },
    });
    await expect(
      failingAuditPlane.publish(makeRequest({ token: adminToken() }), {
        template: "outage",
        title: "Audit must succeed",
        body: "Alert",
        affectedAreas: ["courses"],
      })
    ).rejects.toMatchObject({ status: 503, code: "AUDIT_PERSISTENCE_FAILED" });
    expect((await createFileBroadcastStore(storeFile).readState()).active).toBeNull();

    const prevNodeEnv = process.env.NODE_ENV;
    const prevStorePath = process.env.EMERGENCY_BROADCAST_STORE_PATH;
    try {
      process.env.NODE_ENV = "production";
      delete process.env.EMERGENCY_BROADCAST_STORE_PATH;
      const prodUnconfigured = createEmergencyBroadcastControlPlane({ authSecret: AUTH_SECRET });
      await expect(prodUnconfigured.getActive()).rejects.toMatchObject({
        status: 503,
        code: "CONTROL_PLANE_UNAVAILABLE",
      });
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      if (prevStorePath !== undefined) process.env.EMERGENCY_BROADCAST_STORE_PATH = prevStorePath;
    }
  });
});

describe("Next.js emergency broadcast HTTP route handlers & SSE stream (#750)", () => {
  let tmpDir;
  let prevStorePath;
  let prevSecret;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "dnb-route-"));
    prevStorePath = process.env.EMERGENCY_BROADCAST_STORE_PATH;
    prevSecret = process.env.EMERGENCY_BROADCAST_AUTH_SECRET;
    process.env.EMERGENCY_BROADCAST_STORE_PATH = path.join(tmpDir, "route-state.json");
    process.env.EMERGENCY_BROADCAST_AUTH_SECRET = AUTH_SECRET;
  });

  afterEach(async () => {
    if (prevStorePath === undefined) delete process.env.EMERGENCY_BROADCAST_STORE_PATH;
    else process.env.EMERGENCY_BROADCAST_STORE_PATH = prevStorePath;
    if (prevSecret === undefined) delete process.env.EMERGENCY_BROADCAST_AUTH_SECRET;
    else process.env.EMERGENCY_BROADCAST_AUTH_SECRET = prevSecret;
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("serves cache-controlled public GET, ETag 304, authenticated POST/DELETE, and SSE updates", async () => {
    const emergencyRoute = await import("@/app/api/admin/broadcasts/emergency/route");
    const activeRoute = await import("@/app/api/admin/broadcasts/emergency/active/route");
    const streamRoute = await import("@/app/api/admin/broadcasts/emergency/stream/route");

    const token = mintJwt({ sub: "ops-1", role: "admin", tier: "super_admin" });
    const ac = new AbortController();
    const sseRes = await streamRoute.GET({ signal: ac.signal });
    expect(sseRes.headers.get("Content-Type")).toContain("text/event-stream");
    const reader = sseRes.body.getReader();
    const firstChunk = new TextDecoder().decode((await reader.read()).value);
    expect(firstChunk).toContain("event: snapshot");

    const postRes = await emergencyRoute.POST(
      new Request("http://localhost/api/admin/broadcasts/emergency", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          "X-Correlation-Id": "corr-http-1",
        },
        body: JSON.stringify({
          template: "outage",
          title: "HTTP route outage",
          body: "Testing HTTP route handler.",
          affectedAreas: ["library"],
        }),
      })
    );
    expect(postRes.status).toBe(201);
    expect(postRes.headers.get("X-Correlation-Id")).toBe("corr-http-1");

    const pushChunk = new TextDecoder().decode((await reader.read()).value);
    expect(pushChunk).toContain("event: update");
    expect(pushChunk).toContain("HTTP route outage");
    ac.abort();

    const getRes = await activeRoute.GET(
      new Request("http://localhost/api/admin/broadcasts/emergency/active")
    );
    expect(getRes.status).toBe(200);
    const etag = getRes.headers.get("ETag");
    expect(etag).toBe('"eb-v1"');

    const notModified = await activeRoute.GET(
      new Request("http://localhost/api/admin/broadcasts/emergency/active", {
        headers: { "If-None-Match": etag },
      })
    );
    expect(notModified.status).toBe(304);

    const delRes = await activeRoute.DELETE(
      new Request("http://localhost/api/admin/broadcasts/emergency/active", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}`, "If-Match": etag },
      })
    );
    expect(delRes.status).toBe(200);
    expect((await delRes.json()).broadcast).toBeNull();
  });
});
