"use client";

import { useEffect, useRef } from "react";
import { AgentView } from "./agent-view";

/**
 * 悬浮窗内容：复用整页的 `<AgentView>`，只切换 `variant="dock"`。
 * 打开后把焦点放到输入框，关闭由外层抽屉负责。
 */
export function AgentDockPanel(_props: { onClose: () => void }) {
  const containerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const textarea = containerRef.current?.querySelector("textarea");
    textarea?.focus();
  }, []);
  return (
    <div ref={containerRef} className="flex h-full min-h-0 flex-1 flex-col">
      <AgentView variant="dock" />
    </div>
  );
}
