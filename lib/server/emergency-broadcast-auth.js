import crypto from "node:crypto";
import { getAdminTier, TIERS } from "../auth/admin-tiers";
import { normalizeRole, ROLES } from "../auth/roles";
import { ControlPlaneError } from "./emergency-broadcast-store";

function parseCookies(cookieHeader) {
  if (!cookieHeader || typeof cookieHeader !== "string") return {};
  return Object.fromEntries(
    cookieHeader.split(";").map((part) => {
      const idx = part.indexOf("=");
      if (idx === -1) return [part.trim(), ""];
      return [part.slice(0, idx).trim(), decodeURIComponent(part.slice(idx + 1).trim())];
    })
  );
}

function verifyHs256Jwt(token, secret, nowMs = Date.now()) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, signatureB64] = parts;
  if (secret) {
    const expected = crypto
      .createHmac("sha256", secret)
      .update(`${headerB64}.${payloadB64}`)
      .digest("base64url");
    const sigBuf = Buffer.from(signatureB64);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      throw new ControlPlaneError(401, "INVALID_SIGNATURE", "Invalid authentication signature");
    }
  }
  try {
    const claims = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    if (typeof claims.exp === "number" && claims.exp * 1000 <= nowMs) {
      throw new ControlPlaneError(401, "TOKEN_EXPIRED", "Session token has expired");
    }
    return claims;
  } catch (err) {
    if (err instanceof ControlPlaneError) throw err;
    throw new ControlPlaneError(401, "MALFORMED_TOKEN", "Malformed session token");
  }
}

export function authenticateAdminOperator(request, options = {}) {
  const secret = options.authSecret ?? process.env.EMERGENCY_BROADCAST_AUTH_SECRET ?? "";
  const nowMs = options.now ? options.now() : Date.now();
  const authHeader = request?.headers?.get?.("authorization") || "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const cookies = parseCookies(request?.headers?.get?.("cookie") || "");
  const token = bearer || cookies.authToken || "";

  if (!token) {
    throw new ControlPlaneError(401, "UNAUTHENTICATED", "Admin authentication required");
  }

  let claims = verifyHs256Jwt(token, secret, nowMs);
  if (!claims && !secret && cookies.userInfo) {
    try {
      claims = JSON.parse(cookies.userInfo);
    } catch {
      throw new ControlPlaneError(401, "INVALID_SESSION", "Malformed user session cookie");
    }
  }
  if (!claims || typeof claims !== "object") {
    throw new ControlPlaneError(401, "INVALID_SESSION", "Unable to verify admin session");
  }

  const role = normalizeRole(claims.role);
  if (role !== ROLES.ADMIN) {
    throw new ControlPlaneError(403, "FORBIDDEN", "Admin or super-admin role required");
  }
  const tier = getAdminTier(claims);
  if (options.requireSuperAdmin && tier !== TIERS.SUPER_ADMIN) {
    throw new ControlPlaneError(403, "SUPER_ADMIN_REQUIRED", "Super-admin authorization required");
  }
  const actorId = String(claims.sub || claims.id || claims.userId || "").trim();
  if (!actorId) {
    throw new ControlPlaneError(401, "MISSING_ACTOR_ID", "Authenticated admin identity missing id");
  }
  return { id: actorId, role: ROLES.ADMIN, tier };
}
