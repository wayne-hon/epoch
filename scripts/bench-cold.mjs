/**
 * 冷启动基准：进程刚起来、缓存为空时的第一波请求。
 * 用 node fetch 计时（避开 PowerShell 首次请求开销）。
 */
const API = "http://localhost:4000";
const paths = [
  ["/market/overview", "/api/v1/market/overview"],
  ["/market/map limit=200", "/api/v1/market/map?universe=cn&weight=marketCap&limit=200"],
  ["/instruments?limit=200", "/api/v1/instruments?market=cn&limit=200"],
  ["/instruments/600519.SH", "/api/v1/instruments/600519.SH"],
  ["/profile/600519 (cold)", "/api/v1/instruments/600519.SH/profile"],
  ["/profile/600519 (warm)", "/api/v1/instruments/600519.SH/profile"],
  ["/candles 500", "/api/v1/instruments/600519.SH/candles?interval=1d&limit=500"],
];

// Warm the socket for the very first entry so the number is the server, not DNS.
try {
  await (await fetch(`${API}/api/v1/health`)).arrayBuffer();
} catch {
  // health may be 404; the socket is what matters.
}

for (const [label, path] of paths) {
  const started = performance.now();
  const response = await fetch(`${API}${path}`);
  await response.arrayBuffer();
  console.log(
    `${label.padEnd(26)} ${(performance.now() - started).toFixed(1).padStart(8)}ms status=${response.status}`,
  );
}
