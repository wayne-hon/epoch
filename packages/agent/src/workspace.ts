import { z } from "zod";
export const efforts = ["auto", "low", "medium", "high"] as const;
export type Effort = (typeof efforts)[number];
const name = z.string().trim().min(1).max(60);
export const folderCommand = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), name }),
  z.object({ action: z.literal("rename"), name, id: z.uuid() }),
  z.object({ action: z.literal("delete"), id: z.uuid() }),
]);
export type FolderCommand = z.infer<typeof folderCommand>;
export const workspaceCommand = z.discriminatedUnion("action", [
  z.object({ action: z.literal("rename"), title: z.string().trim().min(1).max(80) }),
  z.object({ action: z.literal("move"), workspaceId: z.uuid().nullable() }),
  z.object({ action: z.literal("effort"), effort: z.enum(efforts) }),
  z.object({ action: z.literal("archive"), archived: z.boolean() }),
  z.object({ action: z.literal("branch") }),
  z.object({ action: z.literal("delete"), confirm: z.uuid() }),
  z.object({ action: z.literal("model"), model: z.string().min(1).max(200) }),
]);
export type WorkspaceCommand = z.infer<typeof workspaceCommand>;
