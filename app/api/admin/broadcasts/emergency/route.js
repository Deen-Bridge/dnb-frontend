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
    const result = await defaultEmergencyControlPlane.getHistory(request);
    return NextResponse.json(result, {
      status: 200,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(request) {
  let payload;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Request body must be valid JSON", code: "MALFORMED_JSON" },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }
  try {
    const result = await defaultEmergencyControlPlane.publish(request, payload);
    return NextResponse.json(
      {
        broadcast: result.broadcast,
        version: result.version,
        correlationId: result.correlationId,
        action: result.action,
      },
      {
        status: result.replayed ? 200 : 201,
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
