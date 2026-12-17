import { agent } from "./agent";
import { core } from "./core";
import { errors } from "./errors";
import { knowledge } from "./knowledge";
import { ledger } from "./ledger";
import { live } from "./live";
import { market } from "./market";
import { research } from "./research";
import { symbolPage } from "./symbol-page";
import { system } from "./system";
import { team } from "./team";
import { usage } from "./usage";
import { watchlist } from "./watchlist";
import { workbench } from "./workbench";

/**
 * Chinese dictionary, aggregated from the domain files in this directory.
 *
 * This object is the source of truth for translation keys: `TranslationKey` is
 * derived from it, so a key exists only if one of the domain files declares it.
 * Adding copy means editing exactly one domain file instead of a 400-line
 * dictionary, which is what keeps parallel branches from colliding.
 */
export const zh = {
  ...core,
  ...knowledge,
  ...errors,
  ...market,
  ...research,
  ...workbench,
  ...agent,
  ...team,
  ...ledger,
  ...live,
  ...usage,
  ...symbolPage,
  ...system,
  ...watchlist,
} as const;

export type TranslationKey = keyof typeof zh;
