import { cn } from "@epoch/ui";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
export function Markdown({
  children,
  resolveLink,
}: {
  children: string;
  resolveLink?: (href: string) => string | undefined;
}) {
  return (
    <div
      className={cn(
        "min-w-0 break-words text-sm leading-relaxed text-foreground/90",
        "[&_p]:my-2 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0",
        "[&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:pl-5",
        "[&_li]:my-0.5 [&_li]:pl-0.5",
        "[&_strong]:font-semibold [&_strong]:text-foreground",
        "[&_em]:text-foreground/80",
        "[&_a]:text-accent [&_a]:underline [&_a]:underline-offset-2",
        "[&_h1]:mt-4 [&_h1]:text-base [&_h1]:font-semibold [&_h1]:text-foreground",
        "[&_h2]:mt-4 [&_h2]:text-sm [&_h2]:font-semibold [&_h2]:text-foreground",
        "[&_h3]:mt-3 [&_h3]:text-sm [&_h3]:font-medium [&_h3]:text-foreground",
        "[&_code]:rounded [&_code]:bg-panel [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[0.85em]",
        "[&_pre]:my-3 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:border [&_pre]:border-border/70 [&_pre]:bg-background/60 [&_pre]:p-3",
        "[&_pre_code]:bg-transparent [&_pre_code]:p-0",
        "[&_table]:my-3 [&_table]:w-full [&_table]:text-xs",
        "[&_th]:border-b [&_th]:border-border [&_th]:px-2 [&_th]:py-1.5 [&_th]:text-left [&_th]:font-medium",
        "[&_td]:border-b [&_td]:border-border/50 [&_td]:px-2 [&_td]:py-1.5",
        "[&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-3 [&_blockquote]:text-muted",
        "[&_hr]:my-4 [&_hr]:border-border/60",
      )}
    >
      <ReactMarkdown
        skipHtml
        remarkPlugins={[remarkGfm]}
        components={{
          img: ({ alt }) => <span>{alt}</span>,
          table: ({ children }) => (
            <div className="overflow-x-auto">
              <table>{children}</table>
            </div>
          ),
          a: ({ href, children: label }) => {
            const url = href && resolveLink ? resolveLink(href) : href;
            if (!url) return <span className="text-muted">{label}</span>;
            return (
              <a
                href={url}
                target={url.startsWith("/knowledge?") && resolveLink ? undefined : "_blank"}
                rel="noreferrer"
              >
                {label}
              </a>
            );
          },
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
