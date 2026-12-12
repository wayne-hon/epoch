import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Platform roles, ordered from least to most privileged.
 *
 * This is the vocabulary the `users.role` CHECK constraint and the API role
 * guards share: `viewer < researcher < approver < executor`. The separation of
 * duties the architecture promises ("agent proposes, human approves, execution
 * is separate") is enforced here, not in the agent prompts.
 */
export const USER_ROLES = ["viewer", "researcher", "approver", "executor"] as const;
export type UserRole = (typeof USER_ROLES)[number];

/** Least-privileged role that can still author research records. */
export const DEFAULT_USER_ROLE: UserRole = "researcher";

/** Generated from {@link USER_ROLES} so the CHECK cannot drift from the type. */
const roleCheck = sql.raw(`"role" in (${USER_ROLES.map((role) => `'${role}'`).join(", ")})`);

/**
 * Identity tables consumed by Better Auth through the Drizzle adapter.
 *
 * Column names are snake_case, model keys match the names Better Auth expects
 * (`user`, `session`, `account`, `verification`). They are mapped explicitly in
 * `@epoch/auth`. Timestamps are UTC epoch milliseconds in the database and
 * `Date` objects in the drizzle row types, which is what Better Auth expects.
 *
 * `role` is the platform's authorisation tier (not a Better Auth plugin role).
 * It defaults to `researcher` both here and in the migration, so existing rows
 * are provisioned without a data backfill: a legacy account keeps writing
 * research, but cannot approve a human gate.
 */
export const users = sqliteTable(
  "users",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    email: text("email").notNull().unique(),
    emailVerified: integer("email_verified", { mode: "boolean" }).notNull().default(false),
    image: text("image"),
    role: text("role", { enum: USER_ROLES }).notNull().default(DEFAULT_USER_ROLE),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [index("users_email_idx").on(table.email), check("users_role_check", roleCheck)],
);

export const sessions = sqliteTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    token: text("token").notNull().unique(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [index("sessions_user_idx").on(table.userId)],
);

export const accounts = sqliteTable(
  "accounts",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: integer("access_token_expires_at", { mode: "timestamp_ms" }),
    refreshTokenExpiresAt: integer("refresh_token_expires_at", { mode: "timestamp_ms" }),
    scope: text("scope"),
    password: text("password"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [index("accounts_user_idx").on(table.userId)],
);

export const verifications = sqliteTable(
  "verifications",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [index("verifications_identifier_idx").on(table.identifier)],
);

export type UserRow = typeof users.$inferSelect;
export type NewUserRow = typeof users.$inferInsert;
