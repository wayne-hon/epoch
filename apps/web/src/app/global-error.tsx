"use client";

import { useEffect } from "react";

/**
 * Root error boundary.
 *
 * This renders when the root layout itself throws, so it cannot rely on the app
 * shell, providers or dictionaries. Keep it self-contained and dependency-free.
 */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <html lang="zh-CN">
      <body
        style={{
          margin: 0,
          minHeight: "100vh",
          display: "grid",
          placeItems: "center",
          background: "#101317",
          color: "#f2f4f7",
          fontFamily: "ui-sans-serif, system-ui, sans-serif",
          padding: "24px",
        }}
      >
        <main style={{ maxWidth: "28rem", textAlign: "center" }}>
          <p style={{ fontSize: 11, letterSpacing: "0.2em", color: "#f87171" }}>ERROR</p>
          <h1 style={{ margin: "12px 0 8px", fontSize: 22, fontWeight: 600 }}>
            Epoch 无法启动 / Epoch failed to start
          </h1>
          <p style={{ margin: 0, fontSize: 13, lineHeight: 1.6, color: "#98a2b3" }}>
            页面渲染失败。请刷新重试；如果问题持续，请检查 API 与数据库是否可用。
            <br />
            The shell could not render. Reload, then check the API and database if it persists.
          </p>
          {error.digest ? (
            <p style={{ marginTop: 12, fontSize: 11, color: "#667085" }}>digest: {error.digest}</p>
          ) : null}
          <button
            type="button"
            onClick={reset}
            style={{
              marginTop: 24,
              height: 36,
              padding: "0 18px",
              borderRadius: 8,
              border: "1px solid #344054",
              background: "#1a1f27",
              color: "#f2f4f7",
              fontSize: 13,
              cursor: "pointer",
            }}
          >
            重试 / Retry
          </button>
        </main>
      </body>
    </html>
  );
}
