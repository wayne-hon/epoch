import { cn } from "@epoch/ui";

export function Stat({
  label,
  value,
  hint,
  tone = "default",
  className,
}: {
  label: string;
  value: string;
  hint?: string;
  tone?: "default" | "up" | "down" | "muted";
  className?: string;
}) {
  return (
    <div className={cn("px-4 py-3", className)}>
      <div className="text-[10px] uppercase tracking-[0.14em] text-faint">{label}</div>
      <div
        className={cn(
          "num mt-1 text-sm text-foreground",
          tone === "up" && "text-up",
          tone === "down" && "text-down",
          tone === "muted" && "text-muted",
        )}
      >
        {value}
      </div>
      {hint ? <div className="mt-0.5 text-[10px] text-faint">{hint}</div> : null}
    </div>
  );
}
