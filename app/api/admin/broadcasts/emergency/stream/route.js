import {
  defaultEmergencyControlPlane,
  subscribeEmergencyStream,
} from "@/lib/server/emergency-broadcast-control-plane";

export async function GET(request) {
  const encoder = new TextEncoder();
  let unsubscribe = null;

  const stream = new ReadableStream({
    async start(controller) {
      const sendEvent = (eventName, data) => {
        controller.enqueue(
          encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`)
        );
      };

      try {
        const snapshot = await defaultEmergencyControlPlane.getActive();
        sendEvent("snapshot", {
          broadcast: snapshot.broadcast,
          version: snapshot.version,
        });
      } catch {
        sendEvent("unavailable", { available: false });
      }

      unsubscribe = subscribeEmergencyStream((evt) => {
        sendEvent("update", {
          broadcast: evt.broadcast,
          version: evt.version,
          action: evt.action,
        });
      });

      request?.signal?.addEventListener?.("abort", () => {
        if (unsubscribe) unsubscribe();
        try {
          controller.close();
        } catch {
          // Stream already closed.
        }
      });
    },
    cancel() {
      if (unsubscribe) unsubscribe();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
