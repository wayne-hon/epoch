import type { Auth, SessionUser } from "@epoch/auth";
import { ApiErrorSchema } from "@epoch/core";
import type { z } from "zod";
import { unauthorized } from "../lib/errors";

/**
 * Guard for operator endpoints (system config, job triggers, datasource rules).
 *
 * Anonymous access is only allowed when the whole auth layer is disabled
 * (local development / tests); once authentication exists, the caller must be
 * signed in.
 */
export function requireOperator(auth: Auth | null, user: SessionUser | null): void {
  if (!auth) return;
  if (!user) throw unauthorized("Sign in to manage system settings");
}

/** Builds an OpenAPI `content` entry from a Zod schema. */
export function jsonContent<T extends z.ZodType>(schema: T, description: string) {
  return {
    description,
    content: { "application/json": { schema } },
  };
}

export function errorContent(description: string) {
  return jsonContent(ApiErrorSchema, description);
}
