/**
 * 性能基准：API 端点 + 关键查询（可复现的前后对比）。
 *
 * 用法：
 *   node bench.mjs                     # 默认 5 轮
 *   node bench.mjs --rounds 10
 */
import { DatabaseSync } from "node:sqlite";

const roundsArg = process.argv.find((arg) => arg.startsWith("--rounds"));
const rounds = roundsArg ? Number(roundsArg.split("=")[1] ?? 5) : 5;
const API = "http://localhost:4000";
const DB_PATH = "D:/quanta/epoch/.data/epoch.sqlite";

const endpoints = [
  ["GET /market/overview", "/api/v1/market/overview"],
  ["GET /market/map?limit=200", "/api/v1/market/map?universe=cn&weight=marketCap&limit=200"],
  ["GET /market/map?limit=800", "/api/v1/market/map?universe=cn&weight=marketCap&limit=800"],
  ["GET /instruments?limit=200", "/api/v1/instruments?market=cn&limit=200"],
  ["GET /instruments/600519.SH", "/api/v1/instruments/600519.SH"],
  ["GET /candles 600519 (500)", "/api/v1/instruments/600519.SH/candles?interval=1d&limit=500"],
  [
    "GET /indicators 600519 (500)",
    "/api/v1/instruments/600519.SH/indicators?interval=1d&limit=500",
  ],
  ["GET /profile 600519", "/api/v1/instruments/600519.SH/profile"],
];

function percentile(values, ratio) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))] ?? 0;
}

console.log(`\n=== API (${rounds} rounds each, ms) ===`);
for (const [label, path] of endpoints) {
  const samples = [];
  let bytes = 0;
  for (let index = 0; index < rounds; index += 1) {
    const started = performance.now();
    const response = await fetch(`${API}${path}`);
    const body = await response.arrayBuffer();
    samples.push(performance.now() - started);
    bytes = body.byteLength;
  }
  console.log(
    `${label.padEnd(30)} p50=${percentile(samples, 0.5).toFixed(1).padStart(8)}  ` +
      `p95=${percentile(samples, 0.95).toFixed(1).padStart(8)}  ` +
      `size=${(bytes / 1024).toFixed(1)}KB`,
  );
}

console.log(`\n=== SQLite (${rounds} rounds each, ms) ===`);
const db = new DatabaseSync(DB_PATH, { readOnly: true });
const queries = [
  [
    "summaries window-over-all",
    `WITH ranked AS (
       SELECT instrument_id, ts, close, row_number() OVER (PARTITION BY instrument_id ORDER BY ts DESC) AS rn
       FROM candles WHERE interval = '1d'
     )
     SELECT i.symbol, r.ts, r.close FROM instruments i
     LEFT JOIN ranked r ON r.instrument_id = i.id AND r.rn <= 30
     WHERE i.market = 'cn' ORDER BY i.symbol ASC, r.ts ASC`,
  ],
  [
    "summaries correlated-30",
    `SELECT i.id, i.symbol, c.ts, c.close FROM instruments i
     LEFT JOIN candles c ON c.instrument_id = i.id AND c.interval = '1d'
       AND c.ts >= COALESCE((SELECT x.ts FROM candles x WHERE x.instrument_id = i.id AND x.interval = '1d'
                            ORDER BY x.ts DESC LIMIT 1 OFFSET 29), 0)
     WHERE i.market = 'cn' ORDER BY i.symbol ASC, c.ts ASC`,
  ],
  [
    "latest two closes per instrument",
    `SELECT i.symbol,
            (SELECT ts FROM candles c WHERE c.instrument_id = i.id AND c.interval='1d' ORDER BY ts DESC LIMIT 1) AS ts,
            (SELECT close FROM candles c WHERE c.instrument_id = i.id AND c.interval='1d' ORDER BY ts DESC LIMIT 1) AS close,
            (SELECT close FROM candles c WHERE c.instrument_id = i.id AND c.interval='1d' ORDER BY ts DESC LIMIT 1 OFFSET 1) AS prev
     FROM instruments i WHERE i.market='cn'`,
  ],
  [
    "single instrument 500 bars",
    `SELECT * FROM candles WHERE instrument_id = (SELECT id FROM instruments WHERE symbol='600519.SH')
       AND interval='1d' ORDER BY ts DESC LIMIT 500`,
  ],
  ["instruments list 200", "SELECT * FROM instruments WHERE market='cn' ORDER BY symbol LIMIT 200"],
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
  console.log(
    `${label.padEnd(34)} p50=${percentile(samples, 0.5).toFixed(1).padStart(8)}  ` +
      `p95=${percentile(samples, 0.95).toFixed(1).padStart(8)}  rows=${rows}`,
  );
}
db.close();
