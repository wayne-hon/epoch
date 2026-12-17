import { documentForAttempt } from "./biying-schedule";
import { countRows, type EndpointDefinition } from "./definition";
import { DatasourceError } from "./errors";
import type { EndpointExecution } from "./execute";

/** Deliberately excludes request arguments, URLs, response bodies and error text. */
export interface FeedAttempt {
  id: string;
  provider: string;
  at: number;
  duration: number;
  outcome: string;
  http: number;
  rows: number;
  trigger: string;
}
type Listener = (event: FeedAttempt) => void;
const listeners = new Set<Listener>();
export function observeFeedAttempts(listener: Listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export function recordAttempt(
  definition: EndpointDefinition,
  params: Record<string, unknown>,
  started: number,
  trigger: string,
  result?: EndpointExecution,
  error?: unknown,
) {
  if (!listeners.size) return;
  const at = Date.now();
  const failure = error instanceof DatasourceError ? error : undefined;
  const rows = result ? countRows(result.data) : 0;
  const doc =
    definition.provider === "biying" ? documentForAttempt(definition.id, params) : undefined;
  const partial = (result?.data as { truncated?: boolean })?.truncated === true;
  const event = {
    id: doc ? `${definition.id}#${doc}` : definition.id,
    provider: definition.provider,
    at,
    duration: Math.max(0, at - started),
    outcome: result ? (rows ? (partial ? "partial" : "ok") : "empty") : (failure?.code ?? "failed"),
    http: result?.httpStatus ?? failure?.httpStatus ?? 0,
    rows,
    trigger,
  };
  for (const listener of listeners) {
    try {
      listener(event);
    } catch {
      /* A ledger outage must not change vendor health or trigger fallback. */
    }
  }
}
