import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";
import { cn } from "./cn";

const badgeVariants = cva(
  "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-4 tracking-wide",
  {
    variants: {
      variant: {
        neutral: "border-border bg-panel/60 text-muted",
        up: "border-up/25 bg-up/10 text-up",
        down: "border-down/25 bg-down/10 text-down",
        accent: "border-accent/30 bg-accent/10 text-accent",
        outline: "border-border bg-transparent text-muted",
      },
    },
    defaultVariants: { variant: "neutral" },
  },
);

export type BadgeProps = ComponentProps<"span"> & VariantProps<typeof badgeVariants>;

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}
