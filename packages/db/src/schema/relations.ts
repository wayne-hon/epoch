import { relations } from "drizzle-orm";
import { accounts, sessions, users } from "./auth";
import { candles } from "./candles";
import { instruments } from "./instruments";
import { watchlistItems, watchlists } from "./watchlists";

/**
 * Relational metadata lives in its own module so individual table modules stay
 * acyclic (instruments <-> watchlistItems would otherwise import each other).
 */
export const instrumentsRelations = relations(instruments, ({ many }) => ({
  candles: many(candles),
  watchlistItems: many(watchlistItems),
}));

export const candlesRelations = relations(candles, ({ one }) => ({
  instrument: one(instruments, {
    fields: [candles.instrumentId],
    references: [instruments.id],
  }),
}));

export const usersRelations = relations(users, ({ many }) => ({
  sessions: many(sessions),
  accounts: many(accounts),
  watchlists: many(watchlists),
}));

export const sessionsRelations = relations(sessions, ({ one }) => ({
  user: one(users, { fields: [sessions.userId], references: [users.id] }),
}));

export const accountsRelations = relations(accounts, ({ one }) => ({
  user: one(users, { fields: [accounts.userId], references: [users.id] }),
}));

export const watchlistsRelations = relations(watchlists, ({ many, one }) => ({
  items: many(watchlistItems),
  user: one(users, { fields: [watchlists.userId], references: [users.id] }),
}));

export const watchlistItemsRelations = relations(watchlistItems, ({ one }) => ({
  watchlist: one(watchlists, {
    fields: [watchlistItems.watchlistId],
    references: [watchlists.id],
  }),
  instrument: one(instruments, {
    fields: [watchlistItems.instrumentId],
    references: [instruments.id],
  }),
}));
