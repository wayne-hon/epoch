"use client";

import { cn } from "@epoch/ui";
import { Sparkles, X } from "lucide-react";
import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { useI18n } from "@/lib/i18n";
import { useFloatingWindow } from "./use-floating-window";

/**
 * 全局 Agent 悬浮窗（架构约定）
 *
 * - 状态只有「开/关」一处（context），任意页面通过 `useAgentDock()` 打开；
 * - 窗口是**可拖动、可改大小**的自由浮窗（不是侧边栏/遮罩），不阻塞页面操作；
 *   几何逻辑收敛在 `useFloatingWindow`（纯函数 clampBounds 可单测，位置持久化）；
 * - 会话本身仍由 `<AgentView>` 维护（localStorage session id + 服务端事件流），
 *   和 `/agent` 页共用组件与接口，不复制聊天逻辑；
 * - 内容是 `next/dynamic` + `ssr: false`，首次点击才加载。
 */

const AgentDockPanel = dynamic(
  () => import("./agent-dock-panel").then((module) => module.AgentDockPanel),
  {
    ssr: false,
    loading: () => (
      <div className="flex h-full items-center justify-center text-xs text-faint">
        <span className="animate-pulse">…</span>
      </div>
    ),
  },
);

const DOCK_BOUNDS_KEY = "epoch.agent.dock.bounds";

interface AgentDockState {
  open: boolean;
  toggle: () => void;
  openDock: () => void;
  close: () => void;
}

const AgentDockContext = createContext<AgentDockState | null>(null);

const NOOP_STATE: AgentDockState = {
  open: false,
  toggle: () => undefined,
  openDock: () => undefined,
  close: () => undefined,
};

/** 页面/按钮里打开悬浮窗；未挂载 Provider 时静默降级为 no-op。 */
export function useAgentDock(): AgentDockState {
  return useContext(AgentDockContext) ?? NOOP_STATE;
}

export function AgentDockProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const openDock = useCallback(() => setOpen(true), []);
  const close = useCallback(() => setOpen(false), []);
  const toggle = useCallback(() => setOpen((current) => !current), []);
  const value = useMemo(() => ({ open, toggle, openDock, close }), [open, toggle, openDock, close]);
  return (
    <AgentDockContext.Provider value={value}>
      {children}
      <AgentDockFab />
      {open ? <AgentDockWindow onClose={close} /> : null}
    </AgentDockContext.Provider>
  );
}

function AgentDockFab() {
  const { t } = useI18n();
  const { open, toggle } = useAgentDock();
  const pathname = usePathname();
  // The full-screen page already is the agent; a FAB there would duplicate it.
  if (pathname?.startsWith("/agent")) return null;
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-controls="agent-dock"
      onClick={toggle}
      className={cn(
        "fixed bottom-5 right-5 z-40 inline-flex items-center gap-1.5 rounded-full border border-accent/40 bg-surface/90 px-3 py-2 text-xs font-medium text-foreground shadow-lg backdrop-blur transition-colors hover:bg-surface",
        open && "pointer-events-none opacity-0",
      )}
    >
      <Sparkles className="size-3.5 text-accent" />
      {t("agent.dock.open")}
    </button>
  );
}

function AgentDockWindow({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const { bounds, beginDrag, moveDrag, endDrag } = useFloatingWindow(DOCK_BOUNDS_KEY);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <section
      id="agent-dock"
      role="dialog"
      aria-label={t("agent.title")}
      className="fixed z-50 flex flex-col overflow-hidden rounded-xl border border-border/70 bg-background shadow-2xl"
      style={{ left: bounds.x, top: bounds.y, width: bounds.width, height: bounds.height }}
    >
      <header
        className="flex shrink-0 select-none items-center justify-between gap-2 border-b border-border/70 bg-surface/60 px-2.5 py-1.5"
        style={{ cursor: "grab", touchAction: "none" }}
        onPointerDown={(event) => beginDrag(event, "move")}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
          <Sparkles className="size-3.5 text-accent" />
          {t("agent.title")}
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={onClose}
            aria-label={t("agent.dock.close")}
            className="rounded p-1 text-faint transition-colors hover:bg-panel/60 hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        </div>
      </header>
      <div className="flex min-h-0 flex-1 flex-col">
        <AgentDockPanel onClose={onClose} />
      </div>
      {/* Bottom-right resize grip; also the visual affordance for resizing. */}
      <div
        aria-hidden
        onPointerDown={(event) => beginDrag(event, "resize")}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        className="absolute bottom-0 right-0 size-4 cursor-nwse-resize touch-none"
      >
        <svg viewBox="0 0 16 16" className="size-4 text-faint/70" aria-hidden>
          <path d="M15 6 6 15M15 10l-5 5" stroke="currentColor" strokeWidth="1.2" fill="none" />
        </svg>
      </div>
    </section>
  );
}
