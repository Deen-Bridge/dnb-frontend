import { NextResponse } from "next/server";
import {
  ControlPlaneError,
  defaultEmergencyControlPlane,
} from "@/lib/server/emergency-broadcast-control-plane";

function errorResponse(err) {
  if (err instanceof ControlPlaneError) {
    return NextResponse.json(
      { error: err.message, code: err.code, available: err.status !== 503 },
      { status: err.status, headers: { "Cache-Control": "no-store" } }
    );
  }
  return NextResponse.json(
    { error: "Emergency broadcast control plane error", code: "INTERNAL_ERROR" },
    { status: 500, headers: { "Cache-Control": "no-store" } }
  );
}

export async function GET(request) {
  try {
    const url = new URL(request.url);
    const fresh = url.searchParams.get("fresh") === "1";
    const result = await defaultEmergencyControlPlane.getActive();
    const ifNoneMatch = request?.headers?.get?.("if-none-match") || "";
    if (!fresh && ifNoneMatch && ifNoneMatch === result.etag) {
      return new NextResponse(null, {
        status: 304,
        headers: {
          "Cache-Control": result.cacheControl,
          ETag: result.etag,
          "X-Alert-Version": String(result.version),
          "X-Max-Stale-Age-Seconds": String(result.maxStaleAgeSeconds),
        },
      });
    }
    return NextResponse.json(
      { broadcast: result.broadcast, version: result.version, available: true },
      {
        status: 200,
        headers: {
          "Cache-Control": fresh ? "no-store" : result.cacheControl,
          ETag: result.etag,
          "X-Alert-Version": String(result.version),
          "X-Max-Stale-Age-Seconds": String(result.maxStaleAgeSeconds),
        },
      }
    );
  } catch (err) {
    return errorResponse(err);
  }
}

export async function DELETE(request) {
  let body = {};
  try {
    const text = await request.text();
    if (text) body = JSON.parse(text);
  } catch {
    return NextResponse.json(
      { error: "Malformed JSON body", code: "MALFORMED_JSON" },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }
  try {
    const result = await defaultEmergencyControlPlane.clear(request, body);
    return NextResponse.json(
      { broadcast: null, version: result.version, correlationId: result.correlationId },
      {
        status: 200,
        headers: {
          "Cache-Control": "no-store",
          ETag: `"eb-v${result.version}"`,
          "X-Correlation-Id": result.correlationId,
        },
      }
    );
  } catch (err) {
    return errorResponse(err);
  }
}
