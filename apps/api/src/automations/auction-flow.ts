import { createHash } from "node:crypto";
import { openingResearchPrompt } from "@epoch/agent/capabilities";
import type { Db } from "@epoch/db";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { fetchOpeningSnapshot, opening } from "../agent/dragon";

import {
  extendFocus,
  fetchFocus,
  focusEvidence,
  preparationPrompt,
  prepareFocus,
  verificationPrompt,
} from "../agent/opening-focus";
import { sessionsThrough } from "../agent/short-term";
import { badRequest } from "../lib/errors";
import { assertBinding, bindSession } from "./binding";
import { focusState, handoff } from "./handoff";
import type { ExecuteDeps } from "./service";

export const subscription = z.object({
  sessionId: z.uuid().nullable().optional(),
  focused: z.boolean().optional(),
  enabled: z.boolean(),
  coverage: z.number().int().min(50).max(100),
  notify: z.boolean(),
});
type Config = z.infer<typeof subscription>;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const hook = () => process.env.EPOCH_AUCTION_WEBHOOK;
export async function configure(db: Db, owner: string, c: Config, agent: ExecuteDeps["agent"]) {
  const [existing] = await db.all<[string | null]>(
    sql`SELECT session_id FROM auction_subscriptions WHERE owner=${owner}`,
  );
  const requested = c.sessionId === undefined ? existing?.[0] : c.sessionId;
  const id = await bindSession(db, agent, owner, requested, "dragon", "短线擒龙 · 持续复盘");
  if (c.focused && c.enabled) {
    const state = await agent.getSession(id, owner);
    if (
      state.enabledTools &&
      !["compact_context", "scan_opening_auction"].every((name) =>
        state.enabledTools.includes(name),
      )
    )
      throw badRequest("请为短线擒龙启用上下文压缩与竞价工具");
  }
  await db.run(
    sql`INSERT INTO auction_subscriptions(owner,enabled,coverage,notify,focused,session_id) VALUES(${owner},${+c.enabled},${c.coverage},${+c.notify},${Number(!!c.focused)},${id}) ON CONFLICT(owner) DO UPDATE SET enabled=excluded.enabled,coverage=excluded.coverage,notify=excluded.notify,focused=excluded.focused,session_id=excluded.session_id`,
  );
}
export async function flowView(db: Db, owner: string) {
  const [config] = await db.all<[number, number, number, number, string | null]>(
    sql`SELECT enabled,coverage,notify,focused,session_id FROM auction_subscriptions WHERE owner=${owner}`,
  );
  const rows = await db.all<
    [string, string, number, number, string | null, number, number, number | null, number | null]
  >(
    sql`SELECT day,stage,attempts,due,session,updated,observed,json_array_length(focus,'$.members'),json_extract(focus,'$.frozenAt') FROM auction_flows WHERE owner=${owner} ORDER BY day DESC LIMIT 7`,
  );
  return {
    sessionId: config?.[4] ?? null,
    focused: !!config?.[3],
    enabled: !!config?.[0],
    coverage: config?.[1] ?? 90,
    notify: !!config?.[2],
    available: !!hook(),
    runs: rows.map(([day, stage, attempts, due, session, updated, observed, size, frozenAt]) => ({
      size,
      frozenAt,
      day,
      stage,
      attempts,
      due,
      session,
      updated,
      observed,
    })),
  };
}
async function deliver(owner: string, day: string) {
  const url = new URL(hook() ?? "");
  if (url.protocol !== "https:") throw Error("HTTPS required");
  const id = createHash("sha256").update(`${owner}:${day}`).digest("hex");
  const res = await fetch(url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(8000),
    headers: { "Content-Type": "application/json", "Idempotency-Key": id },
    body: JSON.stringify({ id, event: "dragon.completed", day, text: `${day} 短线擒龙研究已完成` }),
  });
  if (!res.ok) throw Error("Delivery failed");
}
export async function tickFlows(
  { db, agent }: ExecuteDeps,
  now = Date.now(),
  send = deliver,
  read?: () => Promise<unknown>,
) {
  const day = new Date(now + 28800000).toISOString().slice(0, 10);
  const start = Date.parse(`${day}T09:25:00+08:00`),
    end = start + 300000;
  const began = Date.now();
  const clock = () => now + Math.max(0, Date.now() - began);
  const prep = start - 25 * 60000,
    cutoff = start - 10 * 60000;
  const inWindow = now >= start && now < end;
  const planning = now >= prep && now < cutoff;
  if ((planning || inWindow) && sessionsThrough(day, 1)[0] === day)
    await db.run(sql`INSERT OR IGNORE INTO auction_flows(owner,day,stage,due,updated,session)
      SELECT owner,${day},CASE WHEN focused=0 THEN 'waiting' WHEN ${+planning}=1 THEN 'prepare' ELSE 'missed' END,${now},${now},session_id
      FROM auction_subscriptions WHERE enabled=1 AND session_id IS NOT NULL AND (focused=1 OR ${+inWindow}=1)`);
  const pending = await db.all<
    [string, string, string, number, string | null, number, number, number, string | null, number]
  >(
    sql`SELECT f.owner,f.day,f.stage,f.attempts,f.session,s.coverage,s.notify,f.observed,f.focus,s.focused
    FROM auction_flows f JOIN auction_subscriptions s ON s.owner=f.owner
    WHERE s.enabled=1 AND f.session=s.session_id AND f.due<=${now} AND f.stage IN ('prepare','preparing','waiting','analysis','delivery') ORDER BY s.focused DESC`,
  );
  let snapshot: ReturnType<typeof opening> | undefined;
  let selection: ReturnType<typeof prepareFocus> | undefined;
  for (const [
    owner,
    date,
    stage,
    attempts,
    session,
    threshold,
    notify,
    previous,
    stored,
    focused,
  ] of pending) {
    const lease = clock() + 90000;
    const claimed = await db.all(
      sql`UPDATE auction_flows SET due=${lease} WHERE owner=${owner} AND day=${date} AND stage=${stage} AND due<=${now} RETURNING owner`,
    );
    if (!claimed.length) continue;
    let observed = previous,
      raw = stored;
    const save = async (next: string, count = 0, delay = 0, id = session) => {
      const rows =
        await db.all(sql`UPDATE auction_flows SET stage=${next},attempts=${count},due=${now + delay},updated=${clock()},session=${id},observed=${observed},focus=${raw}
        WHERE owner=${owner} AND day=${date} AND due=${lease} AND stage=${stage}
        AND EXISTS(SELECT 1 FROM auction_subscriptions WHERE owner=${owner} AND enabled=1 AND focused=${focused} AND session_id=${session}) RETURNING owner`);
      return rows.length > 0;
    };
    // Mark dispatch before a paid prompt. Never replay an ambiguous send on a scheduler retry.
    const dispatch = async (next: "preparing" | "analysis", text: string, deadline: number) => {
      const id = await assertBinding(db, owner, session, "dragon");
      if ((await agent.getSession(id, owner)).running) {
        await save(stage, attempts + 1, 30000);
        return;
      }
      if (raw)
        raw = JSON.stringify({ ...focusState.parse(JSON.parse(raw)), requestHash: hash(text) });
      if (clock() >= deadline) {
        await save("expired");
        return;
      }
      if (!(await save(next, 0, 15000, id))) return;
      try {
        await agent.prompt(
          id,
          text,
          "prompt",
          owner,
          focused ? `auction.${next}` : "auction.market",
        );
      } catch {
        await db.run(
          sql`UPDATE auction_flows SET stage=${`${next}_failed`} WHERE owner=${owner} AND day=${date} AND stage=${next} AND session=${id}`,
        );
      }
    };
    try {
      const focus = stored ? focusState.parse(JSON.parse(stored)) : null;
      if (stage === "prepare" || stage === "preparing") {
        if (!focused || !planning || day !== date || clock() >= cutoff) {
          await save("missed");
          continue;
        }
        if (stage === "prepare") {
          selection ??= prepareFocus(db, date, now);
          const pool = await selection;
          if (!pool) {
            await save("prepare", attempts + 1, 30000);
            continue;
          }
          const id = await assertBinding(db, owner, session, "dragon");
          const state = await agent.getSession(id, owner);
          if (state.running) {
            await save("prepare", attempts + 1, 30000);
            continue;
          }
          const evidence = await handoff(db, owner, id, date, now);
          const continuing = state.messages.some((m) => m.role === "user");
          if (continuing) await agent.rollover(id, owner, evidence);
          raw = JSON.stringify(focusState.parse(pool));
          await dispatch(
            "preparing",
            preparationPrompt(pool) + (continuing ? "" : `\n${evidence}`),
            cutoff,
          );
          continue;
        }
        if (!session || !focus) {
          await save("preparing_failed");
          continue;
        }
        const state = await agent.getSession(session, owner);
        if (state.running) {
          await save("preparing", attempts, 15000);
          continue;
        }
        const answer = state.messages.at(-1);
        if (
          answer?.role !== "assistant" ||
          answer.stopReason !== "stop" ||
          hash(state.messages.findLast((m) => m.role === "user")?.content ?? "") !==
            focus.requestHash
        ) {
          await save("preparing_failed");
          continue;
        }
        const text = answer.content
          .map((c) => (c.type === "text" ? c.text : ""))
          .join("")
          .trim();
        const members = text && extendFocus(focus.members, text);
        if (!members || clock() >= cutoff) {
          await save("preparing_failed");
          continue;
        }
        raw = JSON.stringify({
          members,
          frozenAt: clock(),
          answerId: answer.id,
          plan: text.slice(0, 12000),
        });
        await save("waiting", 0, start - now);
      } else if (stage === "waiting") {
        if (!inWindow || day !== date || clock() >= end) {
          await save("expired");
          continue;
        }
        if (!!focused !== !!focus) {
          await save("cancelled");
          continue;
        }
        if (focus) {
          if (!session || !focus.answerId || !focus.frozenAt || focus.frozenAt >= cutoff) {
            await save("missed");
            continue;
          }
          const state = await agent.getSession(session, owner);
          if (state.running || state.archived || state.messages.at(-1)?.id !== focus.answerId) {
            await save("cancelled");
            continue;
          }
          const symbols = focus.members.map((m) => m.symbol);
          const previousPrints = focus.prints ?? [];
          const missing = symbols.filter((s) => !previousPrints.some((p) => p.symbol === s));
          const batch = await fetchFocus(date, missing, clock);
          const quotes = [...previousPrints, ...batch.quotes];
          raw = JSON.stringify({ ...focus, prints: quotes });
          const scan = await opening(db, date, now, async () => ({ ...batch, quotes }), symbols);
          const evidence = focusEvidence(focus.members, scan.rows);
          observed = Math.floor((100 * (scan.liveRows ?? 0)) / symbols.length);
          if (clock() >= end) {
            await save("expired");
            continue;
          }
          if (
            observed < threshold ||
            evidence.groups.some((g) => 100 * g.observed < threshold * g.total)
          ) {
            await save(batch.blocked ? "waiting_failed" : "waiting", attempts + 1, 30000);
            continue;
          }
          const current = await agent.getSession(session, owner);
          if (
            current.running ||
            current.archived ||
            current.messages.at(-1)?.id !== focus.answerId
          ) {
            await save("cancelled");
            continue;
          }
          await dispatch("analysis", verificationPrompt(date, observed, evidence), end);
          continue;
        }
        snapshot ??= opening(db, date, now, read ?? (() => fetchOpeningSnapshot(date)));
        const scan = await snapshot;
        if (scan.status === "non_trading_day") {
          await save("skipped");
          continue;
        }
        const valid = scan.liveRows ?? 0;
        observed = Math.floor((100 * valid) / Math.max(scan.universe, 1));
        if (valid < 1000 || observed < threshold) {
          await save("waiting", attempts + 1, 15000);
          continue;
        }
        await dispatch(
          "analysis",
          `${date} 开盘竞价就绪，实时覆盖 ${observed}%。${openingResearchPrompt}`,
          end,
        );
      } else if (stage === "analysis" && session) {
        const state = await agent.getSession(session, owner);
        if (state.running) {
          await save("analysis", attempts, 15000);
          continue;
        }
        const answer = state.messages.at(-1);
        if (
          answer?.role !== "assistant" ||
          answer.stopReason !== "stop" ||
          (focus &&
            (answer.id === focus.answerId ||
              hash(state.messages.findLast((m) => m.role === "user")?.content ?? "") !==
                focus.requestHash))
        ) {
          await save("analysis_failed");
          continue;
        }
        await save(notify ? "delivery" : "completed");
      } else if (stage === "delivery") {
        if (notify) await send(owner, date);
        await save(notify ? "delivered" : "completed", attempts + 1);
      }
    } catch {
      await save(attempts >= 2 ? `${stage}_failed` : stage, attempts + 1, 30000 * 2 ** attempts);
    }
  }
}
