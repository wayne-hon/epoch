/**
 * 基准（读模型版本）：同一组 API 端点 + 关键 SQL 的 p50/p95。
 * 与 scripts/bench.mjs 相同口径，额外测「冷缓存」：重启后第一次。
 */
const API = "http://localhost:4000";
const rounds = Number(process.argv.find((a) => a.startsWith("--rounds"))?.split("=")[1] ?? 8);

const paths = [
  ["GET /market/overview", "/api/v1/market/overview"],
  ["GET /instruments?limit=200", "/api/v1/instruments?market=cn&limit=200"],
  ["GET /instruments/600519.SH", "/api/v1/instruments/600519.SH"],
  ["GET /candles 600519 (500)", "/api/v1/instruments/600519.SH/candles?interval=1d&limit=500"],
  ["GET /profile 600519", "/api/v1/instruments/600519.SH/profile"],
];

const pct = (values, ratio) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))] ?? 0;
};

// 冷路径：先等缓存过期（摘要 60s），这里用进程启动后 0.5s 内的一次请求近似。
console.log(`\n=== API warm (${rounds} rounds) ===`);
for (const [label, path] of paths) {
  const samples = [];
  for (let index = 0; index < rounds; index += 1) {
    const started = performance.now();
    await (await fetch(`${API}${path}`)).arrayBuffer();
    samples.push(performance.now() - started);
  }
  console.log(
    `${label.padEnd(30)} p50=${pct(samples, 0.5).toFixed(1).padStart(7)}ms p95=${pct(samples, 0.95).toFixed(1).padStart(7)}ms`,
  );
}

// 直连库：读模型查询本身。
const { DatabaseSync } = await import("node:sqlite");
const db = new DatabaseSync("D:/quanta/epoch/.data/epoch.sqlite", { readOnly: true });
console.log(`\n=== SQLite (${rounds} rounds) ===`);
const queries = [
  [
    "read-model summaries (5.2k rows)",
    `SELECT i.id, i.symbol, m.sparkline FROM instruments i
     JOIN instrument_daily_read_model m ON m.instrument_id = i.id
     WHERE i.market = 'cn' ORDER BY i.symbol`,
  ],
  [
    "legacy candle-scan summaries",
    `SELECT i.id, i.symbol, c.ts, c.close FROM instruments i
     LEFT JOIN candles c ON c.instrument_id = i.id AND c.interval = '1d'
       AND c.ts >= COALESCE((SELECT x.ts FROM candles x WHERE x.instrument_id = i.id AND x.interval = '1d'
                            ORDER BY x.ts DESC LIMIT 1 OFFSET 29), 0)
     WHERE i.market = 'cn' ORDER BY i.symbol ASC, c.ts ASC`,
  ],
  [
    "freshness check (2 index lookups)",
    `SELECT (SELECT MAX(ts) FROM candles WHERE interval='1d') AS candles_max,
            (SELECT MAX(latest_ts) FROM instrument_daily_read_model) AS model_max`,
  ],
];
for (const [label, sql] of queries) {
  const statement = db.prepare(sql);
  const samples = [];
  let rows = 0;
  for (let index = 0; index < rounds; index += 1) {
    const started = performance.now();
    rows = statement.all().length;
    samples.push(performance.now() - started);
  }
  console.log(`${label.padEnd(34)} p50=${pct(samples, 0.5).toFixed(1).padStart(7)}ms rows=${rows}`);
}
db.close();
