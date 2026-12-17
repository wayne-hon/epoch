import type { DatabaseSync } from "node:sqlite";
import { type FeedAttempt, observeFeedAttempts } from "@epoch/datasource";
import type { Db } from "./types";

const sinks = new WeakMap<Db, (event: FeedAttempt) => void>();
export function traceLoop(db: Db, id: string, status: string, started: number, at: number) {
  sinks.get(db)?.({
    id,
    provider: "system",
    trigger: "interval",
    outcome: status,
    at,
    duration: at - started,
    http: 0,
    rows: 0,
  });
}

/** One binding for the API, or for the database handle of a batch worker. */
export function attachFeedTrace(
  db: Db,
  native: DatabaseSync,
  runId = "",
  warn: () => void = () => {},
) {
  const put = native.prepare(`INSERT INTO feed_trace VALUES(?,?,?,?,?,?,?,1,?,?,?)
 ON CONFLICT DO UPDATE SET calls=calls+1,duration=duration+excluded.duration,
 last_at=max(last_at,excluded.last_at),records=records+excluded.records`);
  const prune = native.prepare("DELETE FROM feed_trace WHERE bucket < ?");
  let day = -1,
    warned = false;
  function save(e: FeedAttempt) {
    try {
      const today = Math.floor((e.at + 28800000) / 86400000);
      if (day !== today) {
        prune.run(e.at - 31 * 86400000);
        day = today;
      }
      put.run(
        Math.floor(e.at / 60000) * 60000,
        e.id,
        e.provider,
        e.trigger,
        runId,
        e.outcome,
        e.http,
        e.duration,
        e.at,
        e.rows,
      );
      warned = false;
    } catch {
      if (!warned) warn();
      warned = true;
    }
  }
  sinks.set(db, save);
  const unsubscribe = observeFeedAttempts(save);
  return () => {
    unsubscribe();
    sinks.delete(db);
  };
}
