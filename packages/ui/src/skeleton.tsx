import type { ComponentProps } from "react";
import { cn } from "./cn";

export function Skeleton({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn("animate-pulse rounded-md bg-panel/80", className)} {...props} />;
}

export function Separator({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn("h-px w-full bg-border/70", className)} {...props} />;
}
