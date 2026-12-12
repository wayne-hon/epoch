import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "../client";
import { DEFAULT_USER_ROLE, USER_ROLES, type UserRole, users } from "../schema";

/**
 * `users.role` is the persistence half of P4: the platform's authorisation tier.
 *
 * The migration (`0008_closed_peter_parker.sql`) adds the column with a
 * `researcher` default, so every pre-existing account is provisioned without a
 * data backfill; this file proves the default, the CHECK constraint and the
 * vocabulary that the API guards and the documentation share.
 */

let handle: DatabaseHandle;

beforeAll(async () => {
  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
}, 120_000);

afterAll(async () => {
  await handle.close();
});

describe("users.role", () => {
  it("defaults to researcher when a user is created without a role", async () => {
    const [row] = await handle.db
      .insert(users)
      .values({ id: "role-default", name: "Default", email: "default@example.com" })
      .returning();

    expect(DEFAULT_USER_ROLE).toBe("researcher");
    expect(row?.role).toBe("researcher");
  });

  it("accepts every role in the vocabulary", async () => {
    for (const role of USER_ROLES) {
      const [row] = await handle.db
        .insert(users)
        .values({
          id: `role-${role}`,
          name: role,
          email: `${role}@example.com`,
          role,
        })
        .returning();
      expect(row?.role).toBe(role);
    }
    expect(USER_ROLES).toEqual(["viewer", "researcher", "approver", "executor"]);
  });

  it("rejects a role outside the vocabulary at the database boundary", async () => {
    let thrown: unknown;
    try {
      await handle.db.insert(users).values({
        id: "role-invalid",
        name: "Invalid",
        email: "invalid@example.com",
        // Deliberately outside the union: the CHECK must reject a bypassed type.
        role: "admin" as unknown as UserRole,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    // Drizzle wraps the driver error: the SQLite cause names the constraint.
    const cause = (thrown as Error & { cause?: Error }).cause;
    expect(String(cause?.message ?? (thrown as Error).message)).toMatch(
      /CHECK constraint failed|users_role_check/i,
    );
  });

  it("keeps the role independent of the Better Auth identity columns", async () => {
    // Updating unrelated columns must not reset the role, and a role change is a
    // plain column update (the API has no endpoint for it: operators use SQL).
    const [row] = await handle.db
      .insert(users)
      .values({ id: "role-update", name: "Before", email: "update@example.com", role: "viewer" })
      .returning();
    expect(row?.role).toBe("viewer");

    const [updated] = await handle.db
      .update(users)
      .set({ name: "After", role: "approver" })
      .where(eq(users.id, "role-update"))
      .returning();
    expect(updated).toMatchObject({ name: "After", role: "approver" });
  });
});
