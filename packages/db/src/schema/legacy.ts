import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { users } from "./auth";

// DDL only. Keep historical tables in Drizzle's schema to avoid generating destructive
// migrations against existing databases. No routes, services or repositories write them.
const inList = (column: string, values: readonly string[]) =>
  sql.raw(`"${column}" in (${values.map((value) => `'${value}'`).join(", ")})`);

export const dailyReviews = sqliteTable(
  "daily_reviews",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    reviewDate: text("review_date").notNull(),
    market: text("market").notNull(),
    planJson: text("plan_json", { mode: "json" }).notNull(),
    reviewJson: text("review_json", { mode: "json" }).notNull(),
    authorId: text("author_id").references(() => users.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("daily_reviews_date_author_uq").on(table.reviewDate, table.authorId),
    index("daily_reviews_author_idx").on(table.authorId),
  ],
);

export const paperAccounts = sqliteTable(
  "paper_accounts",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    strategyId: text("strategy_id").notNull(),
    name: text("name").notNull(),
    initialCapital: real("initial_capital").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [
    index("paper_accounts_strategy_idx").on(table.strategyId),
    index("paper_accounts_created_idx").on(table.createdAt),
    check("paper_accounts_initial_capital_check", sql`"initial_capital" > 0`),
  ],
);
export const paperNav = sqliteTable(
  "paper_nav",
  {
    accountId: text("account_id")
      .notNull()
      .references(() => paperAccounts.id, { onDelete: "cascade" }),
    date: text("date").notNull(),
    nav: real("nav").notNull(),
    cash: real("cash").notNull(),
    positionsValue: real("positions_value").notNull(),
    pnlPct: real("pnl_pct").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.accountId, table.date] }),
    index("paper_nav_date_idx").on(table.date),
    check("paper_nav_nav_check", sql`"nav" >= 0`),
    check("paper_nav_cash_check", sql`"cash" >= 0`),
    check("paper_nav_positions_value_check", sql`"positions_value" >= 0`),
  ],
);

const PAPER_FILL_SIDES = ["buy", "sell"] as const;
export const paperFills = sqliteTable(
  "paper_fills",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    accountId: text("account_id")
      .notNull()
      .references(() => paperAccounts.id, { onDelete: "cascade" }),
    date: text("date").notNull(),
    symbol: text("symbol").notNull(),
    side: text("side", { enum: PAPER_FILL_SIDES }).notNull(),
    qty: real("qty").notNull(),
    price: real("price").notNull(),
    notional: real("notional").notNull(),
    fee: real("fee").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [
    index("paper_fills_account_date_idx").on(table.accountId, table.date),
    index("paper_fills_symbol_idx").on(table.symbol),
    index("paper_fills_created_idx").on(table.createdAt),
    check("paper_fills_side_check", inList("side", PAPER_FILL_SIDES)),
    check("paper_fills_qty_check", sql`"qty" > 0`),
    check("paper_fills_price_check", sql`"price" > 0`),
    check("paper_fills_notional_check", sql`"notional" > 0`),
    check("paper_fills_fee_check", sql`"fee" >= 0`),
  ],
);

const STRATEGY_GATE_CODES = ["paper", "small_capital"] as const;
const STRATEGY_GATE_STATUSES = ["passed", "failed", "pending"] as const;
export const strategyGates = sqliteTable(
  "strategy_gates",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    strategyId: text("strategy_id").notNull(),
    accountId: text("account_id")
      .notNull()
      .references(() => paperAccounts.id, { onDelete: "cascade" }),
    gate: text("gate", { enum: STRATEGY_GATE_CODES }).notNull(),
    status: text("status", { enum: STRATEGY_GATE_STATUSES }).notNull(),
    metrics: text("metrics", { mode: "json" }).notNull(),
    checks: text("checks", { mode: "json" }).notNull(),
    reasons: text("reasons", { mode: "json" }).notNull(),
    evaluatedAt: integer("evaluated_at", { mode: "timestamp_ms" }).notNull(),
    evaluatedDay: text("evaluated_day").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("strategy_gates_account_gate_day_idx").on(
      table.accountId,
      table.gate,
      table.evaluatedDay,
    ),
    index("strategy_gates_strategy_gate_created_idx").on(
      table.strategyId,
      table.gate,
      table.createdAt,
    ),
    index("strategy_gates_account_evaluated_idx").on(table.accountId, table.evaluatedAt),
    check("strategy_gates_gate_check", inList("gate", STRATEGY_GATE_CODES)),
    check("strategy_gates_status_check", inList("status", STRATEGY_GATE_STATUSES)),
  ],
);
