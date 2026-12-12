import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Schema } from "hono/types";
import type { AppBindings } from "../context";

/**
 * The concrete Hono app type every route module receives.
 *
 * The schema parameter is carried through each `register*` function so the
 * composed application type accumulates every route — which is exactly what the
 * end-to-end typed client in `apps/web` consumes.
 */
// biome-ignore lint/complexity/noBannedTypes: Hono represents an empty route schema as {}
export type ApiApp<S extends Schema = {}, BasePath extends string = "/"> = OpenAPIHono<
  AppBindings,
  S,
  BasePath
>;

export type { Schema };
