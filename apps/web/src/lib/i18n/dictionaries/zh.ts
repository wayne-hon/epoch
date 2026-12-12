/**
 * Compatibility re-export.
 *
 * The dictionary now lives in `./zh/`, split by domain. This module stays so
 * existing imports of `dictionaries/zh` keep working while call sites migrate.
 */
export { type TranslationKey, zh } from "./zh/index";
