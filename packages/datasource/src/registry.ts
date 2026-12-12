import { readFile } from "node:fs/promises";
import {
  defineEndpoint,
  describeEndpoint,
  type EndpointCategory,
  type EndpointDefinition,
  type EndpointDefinitionInput,
  type EndpointProvider,
  type EndpointSummary,
  type EndpointTier,
  resolveTierPolicy,
  type TierOverride,
  TierOverrideSchema,
  type TierPin,
  TierPinSchema,
  type TierPolicy,
  type TierRelation,
  tierRelation,
} from "./definition";
import { DatasourceError } from "./errors";
import { parseTierOverrides } from "./probe";

/**
 * The endpoint whitelist.
 *
 * Absorbed from AKTools' `is_interface` allow-list: a name counts only if it
 * was registered here, so the HTTP layer and agent tools can never be talked
 * into calling an arbitrary function. Registration also validates the
 * declarative metadata, which turns catalog typos into startup failures.
 */

export interface EndpointQuery {
  category?: EndpointCategory;
  provider?: EndpointProvider;
  tier?: EndpointTier;
  /** Whitespace-separated fuzzy terms; every term must match some field. */
  q?: string;
  /** Max results; defaults to all matches. */
  limit?: number;
}

export interface RunnableEndpoint {
  definition: EndpointDefinition;
  tier: EndpointTier;
  /** True for `probation`: callers should mark the result as uncertified. */
  probation: boolean;
  /** Human-readable warning; set only for `probation`. */
  notice?: string;
}

/** Field weights for the fuzzy catalog search (id > title > taxonomy > notes). */
const SEARCH_FIELDS: ReadonlyArray<readonly [keyof EndpointDefinition, number]> = [
  ["id", 5],
  ["title", 4],
  ["category", 2],
  ["provider", 2],
  ["notes", 1],
];

export class EndpointRegistry {
  private readonly definitions = new Map<string, EndpointDefinition>();
  /** Manual pins, keyed by endpoint id; consulted only when overrides apply. */
  private readonly pins = new Map<string, TierPin>();

  constructor(initial: readonly EndpointDefinitionInput[] = []) {
    if (initial.length > 0) this.registerAll(initial);
  }

  /** Register one endpoint; duplicate ids are a programming error. */
  register(input: EndpointDefinitionInput): EndpointDefinition {
    const definition = defineEndpoint(input);
    if (this.definitions.has(definition.id)) {
      throw new DatasourceError(
        "duplicate_endpoint",
        `Endpoint "${definition.id}" is already registered; ids must be unique.`,
      );
    }
    this.definitions.set(definition.id, definition);
    return definition;
  }

  /**
   * Register a batch atomically: every definition is validated and checked for
   * duplicates before anything is committed, so a bad catalog cannot leave the
   * registry half-populated.
   */
  registerAll(inputs: readonly EndpointDefinitionInput[]): readonly EndpointDefinition[] {
    const validated = inputs.map((input) => defineEndpoint(input));
    const seen = new Set<string>();
    for (const definition of validated) {
      if (this.definitions.has(definition.id) || seen.has(definition.id)) {
        throw new DatasourceError(
          "duplicate_endpoint",
          `Endpoint "${definition.id}" is already registered; ids must be unique.`,
        );
      }
      seen.add(definition.id);
    }
    for (const definition of validated) this.definitions.set(definition.id, definition);
    return validated;
  }

  /**
   * Every registered definition, in registration order.
   *
   * Used by capability resolution (which groups by `capability`) and by callers
   * that need the executable half of the catalog. Read-only by convention:
   * definitions are immutable data, so mutating one here would not change the
   * registry's copy.
   */
  listDefinitions(): EndpointDefinition[] {
    return [...this.definitions.values()];
  }

  get(id: string): EndpointDefinition | undefined {
    return this.definitions.get(id);
  }

  has(id: string): boolean {
    return this.definitions.has(id);
  }

  /** Like `get`, but throws `unknown_endpoint` with close-name suggestions. */
  require(id: string): EndpointDefinition {
    const definition = this.definitions.get(id);
    if (definition) return definition;
    const suggestions = this.suggest(id);
    const hint =
      suggestions.length > 0
        ? ` Did you mean ${suggestions.map((name) => `"${name}"`).join(", ")}?`
        : "";
    throw new DatasourceError(
      "unknown_endpoint",
      `Unknown endpoint "${id}"; only registered endpoints can be executed.${hint}`,
      { issues: suggestions },
    );
  }

  /**
   * Gate execution: `blocked` is refused, `probation` is allowed but marked.
   * This is the single place that turns a tier into an execution decision.
   */
  assertRunnable(id: string): RunnableEndpoint {
    const definition = this.require(id);
    if (definition.tier === "blocked") {
      throw new DatasourceError(
        "blocked_endpoint",
        `Endpoint "${id}" is blocked${definition.notes ? `: ${definition.notes}` : "; it was withdrawn from the runnable catalog."}`,
      );
    }
    const probation = definition.tier === "probation";
    return {
      definition,
      tier: definition.tier,
      probation,
      ...(probation
        ? { notice: `Endpoint "${id}" is on probation: results are usable but not certified.` }
        : {}),
    };
  }

  /** Replace the tier of a registered endpoint (probe promotion / ban). */
  setTier(id: string, tier: EndpointTier): EndpointDefinition {
    const definition = this.require(id);
    const updated: EndpointDefinition = { ...definition, tier };
    this.definitions.set(id, updated);
    return updated;
  }

  /**
   * Record a manual pin without touching the definition.
   *
   * This is deliberately not a lock: the pin is consulted when overrides are
   * applied (`applyTierOverrides` skips pinned ids), while `setTier` keeps
   * working so an operator can still change the tier by hand after pinning.
   */
  pin(entry: TierPin): void {
    this.pins.set(entry.id, entry);
  }

  /** Drop a recorded pin; returns whether one existed. */
  clearPin(id: string): boolean {
    return this.pins.delete(id);
  }

  isPinned(id: string): boolean {
    return this.pins.has(id);
  }

  /** The recorded pin for an id, if any (used for logging / diagnostics). */
  pinOf(id: string): TierPin | undefined {
    return this.pins.get(id);
  }

  /** Recorded pins, in the order they were applied. */
  listPins(): TierPin[] {
    return [...this.pins.values()];
  }

  /**
   * Catalog listing, sorted by relevance when `q` is given and by id otherwise.
   * Only serialisable summaries leave this method: no transport, no schemas.
   */
  list(query: EndpointQuery = {}): EndpointSummary[] {
    const tokens = tokenize(query.q);
    const limit =
      query.limit === undefined ? Number.POSITIVE_INFINITY : Math.max(1, Math.floor(query.limit));
    const matches: Array<{ definition: EndpointDefinition; score: number }> = [];

    for (const definition of this.definitions.values()) {
      if (query.category !== undefined && definition.category !== query.category) continue;
      if (query.provider !== undefined && definition.provider !== query.provider) continue;
      if (query.tier !== undefined && definition.tier !== query.tier) continue;
      const score = scoreDefinition(definition, tokens);
      if (score === null) continue;
      matches.push({ definition, score });
    }

    matches.sort((left, right) => {
      if (tokens.length > 0 && right.score !== left.score) return right.score - left.score;
      return left.definition.id.localeCompare(right.definition.id);
    });

    return matches.slice(0, limit).map((match) => describeEndpoint(match.definition));
  }

  /** Registered ids in registration order. */
  ids(): string[] {
    return [...this.definitions.keys()];
  }

  get size(): number {
    return this.definitions.size;
  }

  clear(): void {
    this.definitions.clear();
    this.pins.clear();
  }

  /** Close ids for an "unknown endpoint" message (typo / renamed endpoint). */
  private suggest(id: string): string[] {
    const needle = id.trim().toLowerCase();
    if (needle.length === 0) return [];
    return [...this.definitions.keys()]
      .map((candidate) => ({ candidate, score: bigramSimilarity(needle, candidate.toLowerCase()) }))
      .filter((match) => match.score >= 0.5)
      .sort(
        (left, right) => right.score - left.score || left.candidate.localeCompare(right.candidate),
      )
      .slice(0, 3)
      .map((match) => match.candidate);
  }
}

function tokenize(q: string | undefined): string[] {
  if (!q) return [];
  return q
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

/**
 * Relevance score, or `null` when any token matches nothing.
 * All terms must hit some field, so "cn 日线" narrows instead of widening.
 */
function scoreDefinition(definition: EndpointDefinition, tokens: readonly string[]): number | null {
  if (tokens.length === 0) return 0;
  let total = 0;
  for (const token of tokens) {
    let best = 0;
    for (const [field, weight] of SEARCH_FIELDS) {
      const value = definition[field];
      if (typeof value === "string" && value.toLowerCase().includes(token)) {
        best = Math.max(best, weight);
      }
    }
    if (best === 0) return null;
    total += best;
  }
  return total;
}

/** Dice coefficient over character bigrams; cheap and good enough for id typos. */
function bigramSimilarity(left: string, right: string): number {
  if (left === right) return 1;
  const leftBigrams = toBigrams(left);
  const rightBigrams = toBigrams(right);
  if (leftBigrams.size === 0 || rightBigrams.size === 0) return 0;
  let shared = 0;
  for (const bigram of leftBigrams) {
    if (rightBigrams.has(bigram)) shared += 1;
  }
  return (2 * shared) / (leftBigrams.size + rightBigrams.size);
}

function toBigrams(value: string): Set<string> {
  const bigrams = new Set<string>();
  for (let index = 0; index < value.length - 1; index += 1) {
    bigrams.add(value.slice(index, index + 2));
  }
  return bigrams;
}

/** Process-wide registry used by the API layer and agent tools. */
export const endpointRegistry = new EndpointRegistry();

export interface LoadTierOverridesOptions {
  /** Injectable text reader; defaults to `node:fs/promises` `readFile` (UTF-8). */
  readFile?: (path: string) => Promise<string>;
}

/** The pin loader takes the same injectable reader as the override loader. */
export type LoadTierPinsOptions = LoadTierOverridesOptions;

/** Explicit "no usable JSON" marker so the loaders can stay non-throwing. */
type JsonReadResult = { ok: true; value: unknown } | { ok: false };

/**
 * Read a JSON file without ever throwing: a missing file, a permission error,
 * invalid JSON and an empty file all yield `{ ok: false }`, because a stale
 * artifact must not stop the API from starting.
 */
async function readJsonTolerant(
  path: string,
  options: LoadTierOverridesOptions,
): Promise<JsonReadResult> {
  const reader = options.readFile ?? defaultReadTextFile;
  let raw: string;
  try {
    raw = await reader(path);
  } catch {
    return { ok: false };
  }
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

function defaultReadTextFile(path: string): Promise<string> {
  return readFile(path, "utf8");
}

/**
 * Read tier overrides from a probe report on disk.
 *
 * Never throws: a missing file, unreadable file, invalid JSON or a report with
 * no per-interface tier recommendations all yield `[]`, because a stale report
 * must not stop the API from starting. Shape tolerance lives in
 * `parseTierOverrides` (`{ interfaces }`, `{ tiers }`, `{ probes }`,
 * `{ summary: { rows } }` or a bare array).
 */
export async function loadTierOverrides(
  path: string,
  options: LoadTierOverridesOptions = {},
): Promise<TierOverride[]> {
  const result = await readJsonTolerant(path, options);
  return result.ok ? parseTierOverrides(result.value) : [];
}

/**
 * Parse a manual pin file of unknown shape.
 *
 * Accepts the documented `{ "pins": [ ... ] }` shape or a bare array, and
 * tolerates `recommendedTier` as an alias for `tier` so an entry copied out of a
 * probe report still works. Like `parseTierOverrides`, malformed entries are
 * dropped and a later entry for the same id wins.
 */
export function parseTierPins(value: unknown): TierPin[] {
  const pins = new Map<string, TierPin>();
  for (const candidate of pinCandidates(value)) {
    const pin = readTierPin(candidate);
    if (pin) pins.set(pin.id, pin);
  }
  return [...pins.values()];
}

function pinCandidates(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== "object" || value === null) return [];
  const pins = (value as Record<string, unknown>).pins;
  return Array.isArray(pins) ? pins : [];
}

function readTierPin(candidate: unknown): TierPin | undefined {
  if (typeof candidate !== "object" || candidate === null) return undefined;
  const record = candidate as Record<string, unknown>;
  const parsed = TierPinSchema.safeParse({
    id: record.id,
    tier: record.tier ?? record.recommendedTier,
    ...(typeof record.reason === "string" ? { reason: record.reason } : {}),
    ...(typeof record.pinnedAt === "string" ? { pinnedAt: record.pinnedAt } : {}),
  });
  return parsed.success ? parsed.data : undefined;
}

/**
 * Read manual tier pins from disk.
 *
 * Never throws: a missing file, unreadable file, invalid JSON or a file without
 * a `pins` array all yield `[]`. Pins are operator intent, so they are read and
 * applied before any probe report is.
 */
export async function loadTierPins(
  path: string,
  options: LoadTierPinsOptions = {},
): Promise<TierPin[]> {
  const result = await readJsonTolerant(path, options);
  return result.ok ? parseTierPins(result.value) : [];
}

/** What `applyTierPins` changed, and which pins could not be used. */
export interface TierPinApplication {
  /** Pins written into the registry (including no-op re-pins). */
  applied: Array<{
    id: string;
    from: EndpointTier;
    to: EndpointTier;
    reason?: string;
    pinnedAt?: string;
  }>;
  /** Entries left alone: not registered, or not a valid `{ id, tier }` pin. */
  skipped: Array<{ id: string; reason: "unknown_endpoint" | "invalid_pin" }>;
}

/**
 * Apply manual pins to a registry: write the tier and record the pin.
 *
 * A later pin for the same id wins (pin files are hand-edited during incidents,
 * so the last line is the current decision). Unknown ids and malformed entries
 * are reported in `skipped` instead of throwing, mirroring `applyTierOverrides`.
 * Pins do not lock the tier: `setTier` keeps working afterwards.
 */
export function applyTierPins(
  registry: EndpointRegistry,
  pins: readonly TierPin[],
): TierPinApplication {
  const applied: TierPinApplication["applied"] = [];
  const skipped: TierPinApplication["skipped"] = [];

  // Index of the pin that owns each id: only the last occurrence is applied, so
  // a corrected pin at the end of the file wins without rewriting history.
  const lastIndex = new Map<string, number>();
  for (let index = 0; index < pins.length; index += 1) {
    const parsed = TierPinSchema.safeParse(pins[index]);
    if (parsed.success) lastIndex.set(parsed.data.id, index);
  }

  for (let index = 0; index < pins.length; index += 1) {
    const parsed = TierPinSchema.safeParse(pins[index]);
    if (!parsed.success) {
      skipped.push({ id: readPinId(pins[index]), reason: "invalid_pin" });
      continue;
    }
    const pin = parsed.data;
    if (lastIndex.get(pin.id) !== index) continue;

    const definition = registry.get(pin.id);
    if (!definition) {
      skipped.push({ id: pin.id, reason: "unknown_endpoint" });
      continue;
    }
    const from = definition.tier;
    if (from !== pin.tier) registry.setTier(pin.id, pin.tier);
    registry.pin(pin);
    applied.push({
      id: pin.id,
      from,
      to: pin.tier,
      ...(pin.reason ? { reason: pin.reason } : {}),
      ...(pin.pinnedAt ? { pinnedAt: pin.pinnedAt } : {}),
    });
  }

  return { applied, skipped };
}

/** Best-effort id for a skipped pin, used only in the report. */
function readPinId(pin: unknown): string {
  return readOverrideId(pin);
}

/** What `applyTierOverrides` changed, suppressed or refused to touch. */
export interface TierOverrideApplication {
  /** The policy that was actually enforced (invalid values fall back to `all`). */
  policy: TierPolicy;
  /** Known endpoints whose tier was (re)written, including no-op re-applies. */
  applied: Array<{ id: string; from: EndpointTier; to: EndpointTier }>;
  /**
   * Valid recommendations the policy refused to apply. `reason` names the
   * change that was withheld: a promotion under `downgrade-only`, a demotion
   * under `upgrade-only`, or a no-op recommendation that is not a strict change.
   */
  suppressed: Array<{
    id: string;
    from: EndpointTier;
    to: EndpointTier;
    reason: "would-upgrade" | "would-downgrade" | "same-tier";
  }>;
  /** Entries left alone: not registered, malformed, or pinned by an operator. */
  skipped: Array<{ id: string; reason: "unknown_endpoint" | "invalid_override" | "pinned" }>;
}

export interface ApplyTierOverridesOptions {
  /** Defaults to `all`, which keeps the pre-policy behaviour. */
  policy?: TierPolicy;
}

/**
 * Persist probe recommendations into a registry.
 *
 * This is the only bridge from "the probe data recommends X" to "the registry
 * says X": an explicit, auditable write per known endpoint. Unknown ids and
 * malformed entries are reported in `skipped` instead of throwing, so a report
 * generated by a newer catalog still applies to whatever is registered here.
 *
 * Two guards keep automation from destroying human intent:
 * - `policy` may restrict writes to improvements or to demotions only;
 * - pinned ids are skipped entirely (`skipped: "pinned"`), so a manual
 *   conservative demotion survives a stale report. A manual `setTier` after the
 *   pin still works: the pin is consulted only here.
 */
export function applyTierOverrides(
  registry: EndpointRegistry,
  overrides: readonly TierOverride[],
  options: ApplyTierOverridesOptions = {},
): TierOverrideApplication {
  const policy = resolveTierPolicy(options.policy, "all");
  const applied: TierOverrideApplication["applied"] = [];
  const suppressed: TierOverrideApplication["suppressed"] = [];
  const skipped: TierOverrideApplication["skipped"] = [];

  for (const override of overrides) {
    const parsed = TierOverrideSchema.safeParse(override);
    if (!parsed.success) {
      skipped.push({ id: readOverrideId(override), reason: "invalid_override" });
      continue;
    }
    const definition = registry.get(parsed.data.id);
    if (!definition) {
      skipped.push({ id: parsed.data.id, reason: "unknown_endpoint" });
      continue;
    }
    if (registry.isPinned(parsed.data.id)) {
      skipped.push({ id: parsed.data.id, reason: "pinned" });
      continue;
    }
    const from = definition.tier;
    const to = parsed.data.recommendedTier;
    const relation = tierRelation(from, to);
    if (!isAllowedByPolicy(policy, relation)) {
      suppressed.push({ id: parsed.data.id, from, to, reason: suppressionReason(relation) });
      continue;
    }
    if (from !== to) registry.setTier(parsed.data.id, to);
    applied.push({ id: parsed.data.id, from, to });
  }

  return { policy, applied, suppressed, skipped };
}

function isAllowedByPolicy(policy: TierPolicy, relation: TierRelation): boolean {
  if (policy === "all") return true;
  if (policy === "downgrade-only") return relation === "downgrade";
  return relation === "upgrade";
}

function suppressionReason(
  relation: TierRelation,
): TierOverrideApplication["suppressed"][number]["reason"] {
  if (relation === "upgrade") return "would-upgrade";
  if (relation === "downgrade") return "would-downgrade";
  return "same-tier";
}

/** Best-effort id for a skipped entry, used only in the report. */
function readOverrideId(override: unknown): string {
  if (typeof override !== "object" || override === null) return "(unknown)";
  const id = (override as { id?: unknown }).id;
  return typeof id === "string" && id.length > 0 ? id : "(unknown)";
}

export function registerEndpoint(input: EndpointDefinitionInput): EndpointDefinition {
  return endpointRegistry.register(input);
}

export function registerEndpoints(
  inputs: readonly EndpointDefinitionInput[],
): readonly EndpointDefinition[] {
  return endpointRegistry.registerAll(inputs);
}

export function getEndpoint(id: string): EndpointDefinition | undefined {
  return endpointRegistry.get(id);
}

export function listEndpoints(query?: EndpointQuery): EndpointSummary[] {
  return endpointRegistry.list(query);
}

export function assertRunnable(id: string): RunnableEndpoint {
  return endpointRegistry.assertRunnable(id);
}

export function setEndpointTier(id: string, tier: EndpointTier): EndpointDefinition {
  return endpointRegistry.setTier(id, tier);
}
