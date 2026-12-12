import type { TranslationKey } from "../zh/index";
import { agent } from "./agent";
import { analytics } from "./analytics";
import { cockpit } from "./cockpit";
import { core } from "./core";
import { daily } from "./daily";
import { errors } from "./errors";
import { ledger } from "./ledger";
import { live } from "./live";
import { market } from "./market";
import { paper } from "./paper";
import { research } from "./research";
import { risk } from "./risk";
import { symbolPage } from "./symbol-page";
import { system } from "./system";
import { team } from "./team";
import { usage } from "./usage";
import { watchlist } from "./watchlist";
import { workbench } from "./workbench";

/**
 * English dictionary. The `satisfies` clause closes the key set against the
 * Chinese dictionary: forgetting to translate a key is a compile error, not a
 * runtime fallback.
 */
export const en = {
  ...core,
  ...errors,
  ...market,
  ...research,
  ...workbench,
  ...cockpit,
  ...agent,
  ...daily,
  ...team,
  ...ledger,
  ...live,
  ...paper,
  ...risk,
  ...analytics,
  ...usage,
  ...symbolPage,
  ...system,
  ...watchlist,
} satisfies Record<TranslationKey, string>;
