import type { Db } from "@epoch/db";
import {
  accounts,
  DEFAULT_USER_ROLE,
  sessions,
  USER_ROLES,
  type UserRole,
  users,
  verifications,
} from "@epoch/db/schema";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";

export type { UserRole };
/** The platform role vocabulary lives in `@epoch/db/schema`; re-exported here for consumers. */
export { DEFAULT_USER_ROLE, USER_ROLES };

export interface CreateAuthOptions {
  db: Db;
  secret: string;
  /** Public URL of the API, e.g. http://localhost:4000. */
  baseUrl: string;
  /** Browser origins allowed to start an auth flow. */
  trustedOrigins: string[];
}

/**
 * Better Auth is wired through the Drizzle adapter so identity lives in the
 * same database (and the same migrations) as the rest of the platform.
 *
 * Email + password is enabled for the first release; social providers and
 * passkeys are additive changes here.
 */
export function createAuth(options: CreateAuthOptions) {
  return betterAuth({
    appName: "Epoch",
    secret: options.secret,
    baseURL: options.baseUrl,
    trustedOrigins: options.trustedOrigins,
    database: drizzleAdapter(options.db, {
      provider: "sqlite",
      schema: {
        user: users,
        session: sessions,
        account: accounts,
        verification: verifications,
      },
    }),
    /**
     * `role` is a platform authorisation tier, not a Better Auth plugin field:
     * declaring it here makes the Drizzle column part of the session user that
     * `getSession()` returns (Better Auth filters unknown fields out of the
     * response) and makes it typed. `input: false` keeps it out of client
     * sign-up/update payloads - roles are granted by an operator, never
     * self-assigned (see `docs/subsystems/roles.md`).
     */
    user: {
      additionalFields: {
        role: {
          type: "string",
          required: false,
          input: false,
          defaultValue: DEFAULT_USER_ROLE,
        },
      },
    },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      autoSignIn: true,
    },
    session: {
      expiresIn: 60 * 60 * 24 * 30,
      updateAge: 60 * 60 * 24,
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;
export type AuthSession = NonNullable<Awaited<ReturnType<Auth["api"]["getSession"]>>>;

/** Role assumed when a signed-in user's row carries no valid `role` (fail-closed). */
export const FALLBACK_USER_ROLE: UserRole = "viewer";

export function isUserRole(value: unknown): value is UserRole {
  return typeof value === "string" && (USER_ROLES as readonly string[]).includes(value);
}

/**
 * Narrows a role-shaped value to the platform union.
 *
 * Unknown or absent values become `viewer`: authorisation must fail closed, so a
 * malformed role can never grant more privilege than the least-privileged tier.
 */
export function normalizeRole(value: unknown): UserRole {
  return isUserRole(value) ? value : FALLBACK_USER_ROLE;
}

/**
 * The signed-in user as every API handler sees it.
 *
 * Narrowed to the platform role union so guards cannot accidentally compare a
 * free-form string. `role` is non-optional because both the column and the
 * Better Auth field carry `researcher` as their default; the session middleware
 * runs the raw Better Auth user through {@link toSessionUser} to guarantee the
 * narrow type (Better Auth's own inference widens custom fields to `string`).
 */
export type SessionUser = Omit<AuthSession["user"], "role"> & { role: UserRole };

/** Maps a Better Auth session user onto the platform's {@link SessionUser}. */
export function toSessionUser(user: AuthSession["user"]): SessionUser {
  return { ...user, role: normalizeRole((user as { role?: unknown }).role) };
}
