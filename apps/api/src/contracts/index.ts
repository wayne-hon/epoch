/**
 * HTTP contracts, grouped by domain.
 *
 * Everything that crosses the wire lives here (or is re-exported from
 * `@epoch/core`), so a new endpoint adds a file instead of editing one shared
 * `schemas.ts`. That was the last parallel-development hotspot in the API.
 */

export { ApiErrorSchema } from "@epoch/core";
export * from "./account";
export * from "./analytics";
export * from "./audit";
export * from "./automations";
export * from "./datasource";
export * from "./datasource-overview";
export * from "./instruments";
export * from "./jobs";
export * from "./market";
export * from "./packs";
export * from "./paper";
export * from "./portfolio";
export * from "./quotes";
export * from "./registry";
export * from "./research";
export * from "./risk";
export * from "./screener";
export * from "./strategy";
