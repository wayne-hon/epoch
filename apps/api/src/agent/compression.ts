import { z } from "zod";

export const compression = z.object({
  triggerPercent: z
    .number()
    .int()
    .min(20)
    .max(95)
    .default(80)
    .describe("Estimated context occupancy (%)"),
  keepRecentTokens: z
    .number()
    .int()
    .min(256)
    .max(128000)
    .default(16000)
    .describe("Recent tokens retained before summarizing older turns"),
  reserveTokens: z
    .number()
    .int()
    .min(256)
    .max(64000)
    .default(4096)
    .describe("Minimum headroom for generation"),
});

export function compactionPolicy(raw: unknown, window: number) {
  const parsed = compression.safeParse(raw ?? {});
  const config = parsed.success ? parsed.data : compression.parse({});
  const reserveTokens = Math.min(config.reserveTokens, Math.floor(window / 2));
  const trigger = Math.min(window - reserveTokens, (window * config.triggerPercent) / 100);
  return {
    ...config,
    reserveTokens,
    keepRecentTokens: Math.min(config.keepRecentTokens, Math.max(1, Math.floor(trigger / 2))),
  };
}
