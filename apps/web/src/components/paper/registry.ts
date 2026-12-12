import type { PaperAccount } from "@/lib/queries";
import { isUuid } from "./format";

/**
 * Browser-side account registry for `/paper`.
 *
 * The paper API has no "list accounts" read: an account is opened by id, so the
 * page remembers the books this browser created (or opened by id) in
 * localStorage and offers them in the account switcher. The server stays the
 * source of truth — every remembered row is re-fetched by id, and the registry
 * is only a navigation aid. Validation happens on read so a corrupted or
 * hand-edited entry cannot crash the page.
 */

const ACCOUNTS_STORAGE_KEY = "epoch.paper.accounts";
const SELECTED_STORAGE_KEY = "epoch.paper.selected-account";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isPaperAccount(value: unknown): value is PaperAccount {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    isUuid(value.id) &&
    typeof value.strategyId === "string" &&
    value.strategyId.length > 0 &&
    typeof value.name === "string" &&
    value.name.length > 0 &&
    typeof value.initialCapital === "number" &&
    Number.isFinite(value.initialCapital) &&
    value.initialCapital > 0 &&
    typeof value.createdAt === "string"
  );
}

/** Parses the persisted registry, dropping malformed rows and duplicate ids. */
export function parseStoredAccounts(raw: string | null): PaperAccount[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const seen = new Set<string>();
  const accounts: PaperAccount[] = [];
  for (const entry of parsed) {
    if (!isPaperAccount(entry) || seen.has(entry.id)) continue;
    seen.add(entry.id);
    accounts.push(entry);
  }
  return accounts;
}

function sameAccount(a: PaperAccount, b: PaperAccount): boolean {
  return (
    a.name === b.name &&
    a.strategyId === b.strategyId &&
    a.initialCapital === b.initialCapital &&
    a.createdAt === b.createdAt
  );
}

/**
 * Inserts or updates one account by id, preserving insertion order.
 *
 * Returns the previous array when nothing changed, so callers can use the
 * result in a `setState` updater without triggering a render loop.
 */
export function upsertAccount(accounts: PaperAccount[], account: PaperAccount): PaperAccount[] {
  const index = accounts.findIndex((entry) => entry.id === account.id);
  if (index === -1) return [...accounts, account];
  const current = accounts[index] as PaperAccount;
  if (sameAccount(current, account)) return accounts;
  const next = accounts.slice();
  next[index] = account;
  return next;
}

export function readAccounts(): PaperAccount[] {
  if (typeof window === "undefined") return [];
  try {
    return parseStoredAccounts(window.localStorage.getItem(ACCOUNTS_STORAGE_KEY));
  } catch {
    return [];
  }
}

export function writeAccounts(accounts: PaperAccount[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(ACCOUNTS_STORAGE_KEY, JSON.stringify(accounts));
  } catch {
    // Storage can be full or blocked (private mode); the page keeps working,
    // it just loses the convenience list on reload.
  }
}

export function readSelectedAccountId(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const value = window.localStorage.getItem(SELECTED_STORAGE_KEY);
    return value && isUuid(value) ? value : null;
  } catch {
    return null;
  }
}

export function writeSelectedAccountId(accountId: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (accountId) window.localStorage.setItem(SELECTED_STORAGE_KEY, accountId);
    else window.localStorage.removeItem(SELECTED_STORAGE_KEY);
  } catch {
    // See `writeAccounts`: persistence is a convenience, not a requirement.
  }
}
