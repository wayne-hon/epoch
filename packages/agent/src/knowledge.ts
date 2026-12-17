import { z } from "zod";

// One reusable finding, not an attachment or a transcript.
export const claimLimits = { title: 100, body: 1200, evidence: 320, scope: 200 } as const;
export const claimSchema = z.object({
  title: z.string().trim().min(1).max(claimLimits.title),
  body: z.string().trim().min(1).max(claimLimits.body),
  evidence: z.string().trim().max(claimLimits.evidence),
  scope: z.string().trim().max(claimLimits.scope),
});
export type Claim = z.infer<typeof claimSchema>;
export function grounded(claim: Pick<Claim, "scope" | "evidence">) {
  return Boolean(claim.evidence.trim() && claim.scope.trim());
}

export const matchResponse = z.object({
  error: z.object({
    code: z.enum(["DUPLICATE_CLAIM", "SIMILAR_CLAIM"]),
    details: z.object({ id: z.uuid(), title: z.string(), revision: z.number() }),
  }),
});

export type MatchedNote = z.infer<typeof matchResponse>["error"]["details"];
