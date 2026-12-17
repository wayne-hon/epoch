import { streamSSE } from "hono/streaming";
import { HttpError } from "../../lib/errors";
import type { ApiApp, Schema } from "../types";
import { toSessionDto } from "./dto";
import { requireService, requireUserId } from "./shared";

/**
 * Server-sent event stream for one agent session.
 *
 * This is a raw stream rather than an OpenAPI route: the frame sequence is the
 * contract, not a JSON body.
 */
export function registerEventRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  // `get` returns the base `Hono` type, so register in place and keep returning
  // the OpenAPI app: its schema (`S`) and `doc31`/`openapi` surface must survive
  // for the composed app in `app.ts`.
  app.get("/api/v1/agent/sessions/:id/events", async (c) => {
    const userId = requireUserId(c.get("auth"), c.get("user"));
    const service = requireService(c);
    const sessionId = c.req.param("id");
    if (!sessionId) throw new HttpError(400, "BAD_REQUEST", "Missing session id");

    // Subscribe *before* the snapshot is sent, and capture both in one
    // synchronous turn inside the service. Every buffered event therefore has a
    // seq greater than the snapshot's seq, so nothing is lost in between.
    const frames: Array<{ event?: string; data: string }> = [];
    let closed = false;
    let unsubscribe = () => {};
    let wake = () => {};

    const close = () => {
      if (closed) return;
      closed = true;
      unsubscribe();
    };

    const subscription = await service.subscribeWithSnapshot(sessionId, userId, (envelope) => {
      if (closed) return;
      // The raw agent event plus its monotonic seq: a reconnecting client can
      // drop every event whose seq is <= the snapshot seq it applied.
      frames.push({ data: JSON.stringify({ seq: envelope.seq, ...envelope.event }) });
      wake();
    });
    unsubscribe = subscription.unsubscribe;

    // The snapshot is always the first frame; events delivered meanwhile follow
    // it in seq order.
    frames.unshift({
      event: "snapshot",
      data: JSON.stringify({
        session: {
          ...toSessionDto(subscription.snapshot.session),
          running: subscription.snapshot.session.running,
        },
        messages: subscription.snapshot.messages,
        streaming: subscription.snapshot.streaming,
        liveRuns: subscription.snapshot.liveRuns,
        seq: subscription.snapshot.seq,
      }),
    });

    return streamSSE(c, async (stream) => {
      let pumping = false;

      const pump = async (): Promise<void> => {
        if (pumping) return;
        pumping = true;
        try {
          while (!closed && frames.length > 0) {
            const frame = frames.shift();
            if (!frame) break;
            await stream.writeSSE(frame);
          }
        } catch {
          close();
        } finally {
          pumping = false;
        }
      };

      wake = () => void pump();
      stream.onAbort(close);
      void pump();

      try {
        while (!closed) {
          await stream.sleep(15_000);
          if (closed) break;
          frames.push({ event: "ping", data: "{}" });
          void pump();
        }
      } finally {
        close();
      }
    });
  });

  return app;
}
