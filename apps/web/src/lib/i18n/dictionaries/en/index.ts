import type { TranslationKey } from "../zh/index";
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
 * English dictionary. The `satisfies` clause closes the key set against the
 * Chinese dictionary: forgetting to translate a key is a compile error, not a
 * runtime fallback.
 */
export const en = {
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
} satisfies Record<TranslationKey, string>;
