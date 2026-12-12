import { z } from "zod";

export const WatchlistSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  market: z.string(),
  isFeatured: z.boolean(),
  symbols: z.array(z.string()),
});

export const WatchlistCollectionSchema = z.object({
  scope: z.enum(["user", "featured"]),
  watchlists: z.array(WatchlistSchema),
});

export const CreateWatchlistSchema = z.object({
  name: z.string().trim().min(1).max(60),
  market: z.string().trim().max(32).optional(),
  symbols: z.array(z.string().min(1)).max(50).optional(),
});

export const AddWatchlistItemSchema = z.object({
  symbol: z.string().min(1),
});

export const HealthSchema = z.object({
  status: z.enum(["ok", "degraded"]),
  version: z.string(),
  uptimeSeconds: z.number().nonnegative(),
  database: z.enum(["ok", "unavailable"]),
  timestamp: z.iso.datetime(),
});
