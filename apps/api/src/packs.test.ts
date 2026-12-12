import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DailyPack,
  decodeDailyPack,
  decodePack,
  encodePack,
  isoDateToDay,
  type PackBarInput,
  packSha256,
  readDailyBar,
} from "@epoch/core/data-packs";
import { createDatabase, type DatabaseHandle, insertCandles, upsertInstrument } from "@epoch/db";
import {
  buildDailyPack,
  buildPack,
  type DailyPackSummary,
  type PackBuildSummary,
} from "@epoch/db/scripts/pack";
import pino from "pino";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app";
import type { PackManifestEntry } from "./contracts";
import { TtlCache } from "./lib/cache";
import { configurePackRateLimits } from "./routes/packs";

/**
 * Data-pack distribution tests.
 *
 * The packs directory is injected through `PACKS_DIR` (the app itself stays
 * wiring-only) and every test writes into `os.tmpdir()` — the repo-root
 * `data/packs` directory is never touched.
 *
 * Three pack sources are covered:
 * 1. hand-written fixture (`encodePack` + sidecar) for the HTTP contract:
 *    manifest listing, metadata, download, ETag/304, rejection of bad packIds;
 * 2. a real `buildPack()` run over an in-memory SQLite database (1 symbol,
 *    300 bars) for the full build → manifest → download → sha256 chain;
 * 3. a real `buildDailyPack()` v2 run (`EPOCHD` day-major) for the daily
 *    snapshot chain, including decoding the downloaded bytes.
 */

const logger = pino({ level: "silent" });
const DAY_MS = 86_400_000;
const AS_OF = "2024-12-31T23:59:59.999Z";
const FIXTURE_SYMBOLS = ["600519.SH", "AAPL"];
const FIXTURE_PACK_ID = "fixture-2symbols-1d-2024-01-02_2024-12-31";

const ORIGINAL_PACKS_DIR = process.env.PACKS_DIR;

let root: string;
let emptyDir: string;
let fixtureDir: string;
let orphanDir: string;
let builtDir: string;
let dailyDir: string;
let catalogDir: string;
let handle: DatabaseHandle;
let app: ReturnType<typeof createApp>;
let fixture: {
  packId: string;
  buffer: Buffer;
  sha256: string;
  bytes: number;
  metadata: PackManifestEntry;
};
let built: PackBuildSummary;
let builtDaily: DailyPackSummary;

/** Points the route at a directory for the next request. */
function usePacksDir(directory: string): void {
  process.env.PACKS_DIR = directory;
}

function fixtureRows(): PackBarInput[] {
  const firstDay = isoDateToDay("2024-01-02");
  const rows: PackBarInput[] = [];
  for (let index = 0; index < 6; index += 1) {
    rows.push({
      symbolId: 0,
      tsDay: firstDay + index,
      open: 170_000 + index,
      high: 171_000 + index,
      low: 169_000 + index,
      close: 170_500 + index,
      volume: 30_000 + index,
    });
    rows.push({
      symbolId: 1,
      tsDay: firstDay + index,
      open: 19_000 + index,
      high: 19_500 + index,
      low: 18_800 + index,
      close: 19_200 + index,
      volume: 120_000 + index,
    });
  }
  return rows;
}

function writeFixture(directory: string): typeof fixture {
  mkdirSync(directory, { recursive: true });
  const buffer = encodePack(fixtureRows(), {
    symbols: FIXTURE_SYMBOLS,
    codec: "zstd",
    level: 3,
    asOf: AS_OF,
  });
  const sha256 = packSha256(buffer);
  const metadata: PackManifestEntry = {
    packId: FIXTURE_PACK_ID,
    format: "epochpack/1",
    formatVersion: 1,
    kind: "market",
    file: `${FIXTURE_PACK_ID}.epochpack`,
    interval: "1d",
    market: "multi",
    currency: "multi",
    symbols: FIXTURE_SYMBOLS,
    symbolCount: FIXTURE_SYMBOLS.length,
    from: "2024-01-02",
    to: "2024-12-31",
    firstBar: "2024-01-02",
    lastBar: "2024-01-07",
    asOf: AS_OF,
    rowCount: 12,
    bytes: buffer.byteLength,
    sha256,
    codec: "zstd",
    level: 3,
    priceScale: 100,
    producer: "epoch-core/data-packs",
    generatedAt: "2026-12-03T00:00:00.000Z",
  };
  writeFileSync(join(directory, `${FIXTURE_PACK_ID}.epochpack`), buffer);
  writeFileSync(join(directory, `${FIXTURE_PACK_ID}.json`), JSON.stringify(metadata, null, 2));
  return { packId: FIXTURE_PACK_ID, buffer, sha256, bytes: buffer.byteLength, metadata };
}

/** A sidecar without its binary: the metadata endpoint works, download must 404. */
function writeOrphanSidecar(directory: string): void {
  mkdirSync(directory, { recursive: true });
  const packId = "orphan-1d-2024-01-01_2024-01-31";
  writeFileSync(
    join(directory, `${packId}.json`),
    JSON.stringify({ ...fixture.metadata, packId, file: `${packId}.epochpack` }, null, 2),
  );
}

const CATALOG: ReadonlyArray<{
  packId: string;
  market: string;
  kind: PackManifestEntry["kind"];
  format: PackManifestEntry["format"];
  generatedAt: string;
}> = [
  {
    packId: "catalog-cn-daily",
    market: "cn",
    kind: "daily",
    format: "epochpack-daily/1",
    generatedAt: "2026-03-01T00:00:00.000Z",
  },
  {
    packId: "catalog-cn-symbol",
    market: "cn",
    kind: "symbol",
    format: "epochpack/1",
    generatedAt: "2026-01-01T00:00:00.000Z",
  },
  {
    packId: "catalog-multi-market",
    market: "multi",
    kind: "market",
    format: "epochpack/1",
    generatedAt: "2025-12-01T00:00:00.000Z",
  },
  {
    packId: "catalog-us-symbol",
    market: "us",
    kind: "symbol",
    format: "epochpack/1",
    generatedAt: "2026-02-01T00:00:00.000Z",
  },
];

/**
 * Four packs that share the fixture bytes and differ only in `market`, `kind`,
 * `format` and `generatedAt`, so `?market=`/`?kind=`/(`:asOf`) can be asserted.
 */
function writeCatalog(directory: string): void {
  mkdirSync(directory, { recursive: true });
  for (const variant of CATALOG) {
    const metadata: PackManifestEntry = {
      ...fixture.metadata,
      ...variant,
      file: `${variant.packId}.epochpack`,
    };
    writeFileSync(join(directory, `${variant.packId}.json`), JSON.stringify(metadata, null, 2));
    writeFileSync(join(directory, `${variant.packId}.epochpack`), fixture.buffer);
  }
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "epoch-packs-test-"));
  emptyDir = join(root, "empty");
  fixtureDir = join(root, "fixtures");
  orphanDir = join(root, "orphan");
  builtDir = join(root, "built");
  dailyDir = join(root, "daily");
  catalogDir = join(root, "catalog");
  mkdirSync(emptyDir, { recursive: true });
  fixture = writeFixture(fixtureDir);
  writeOrphanSidecar(orphanDir);
  writeCatalog(catalogDir);

  handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
  const instrument = await upsertInstrument(handle.db, {
    symbol: "600519.SH",
    name: "贵州茅台",
    market: "cn",
    exchange: "SSE",
    currency: "CNY",
    assetClass: "equity",
    lotSize: 100,
  });

  // 300 consecutive days inside 2024; prices in CNY, volume in shares.
  const candles = Array.from({ length: 300 }, (_, index) => {
    const close = 1_700 + index;
    return {
      instrumentId: instrument.id,
      interval: "1d" as const,
      ts: new Date(Date.UTC(2024, 0, 1) + index * DAY_MS),
      open: close - 2,
      high: close + 3,
      low: close - 4,
      close,
      volume: 3_000_000 + index * 100,
    };
  });
  await insertCandles(handle.db, candles);

  built = await buildPack({
    db: handle.db,
    symbols: ["600519.SH"],
    from: "2024-01-01",
    to: "2024-12-31",
    outDir: builtDir,
    codec: "zstd",
    level: 3,
    log: () => {},
  });

  // v2 day-major snapshot from the same rows (2024-06-01 is bar index 152).
  builtDaily = await buildDailyPack({
    db: handle.db,
    market: "cn",
    date: "2024-06-01",
    outDir: dailyDir,
    codec: "zstd",
    level: 3,
    log: () => {},
  });

  app = createApp({
    db: handle.db,
    cache: new TtlCache(),
    auth: null,
    config: {
      version: "test",
      apiUrl: "http://localhost:4000",
      webOrigin: "http://localhost:3000",
      trustedOrigins: ["http://localhost:3000"],
    },
    logger,
  });
}, 120_000);

afterAll(async () => {
  await handle.close();
  rmSync(root, { recursive: true, force: true });
  if (ORIGINAL_PACKS_DIR === undefined) {
    delete process.env.PACKS_DIR;
  } else {
    process.env.PACKS_DIR = ORIGINAL_PACKS_DIR;
  }
});

describe("pack distribution", () => {
  it("returns an empty manifest when the packs directory is missing", async () => {
    usePacksDir(join(root, "does-not-exist"));

    const response = await app.request("/api/v1/packs");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { packs: unknown[]; total: number };
    expect(body.packs).toEqual([]);
    expect(body.total).toBe(0);
  });

  it("lists a sidecar, serves metadata and downloads the binary with ETag/304", async () => {
    usePacksDir(fixtureDir);

    const listed = await app.request("/api/v1/packs");
    expect(listed.status).toBe(200);
    const listBody = (await listed.json()) as { packs: PackManifestEntry[]; total: number };
    expect(listBody.total).toBe(1);
    expect(listBody.packs[0]?.packId).toBe(fixture.packId);
    expect(listBody.packs[0]?.sha256).toBe(fixture.sha256);

    const metadataResponse = await app.request(`/api/v1/packs/${fixture.packId}`);
    expect(metadataResponse.status).toBe(200);
    const metadata = (await metadataResponse.json()) as PackManifestEntry;
    expect(metadata.sha256).toBe(fixture.sha256);
    expect(metadata.symbols).toEqual(FIXTURE_SYMBOLS);
    expect(metadataResponse.headers.get("etag")).toBe(`"${fixture.sha256}"`);

    const download = await app.request(`/api/v1/packs/${fixture.packId}?download=1`);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toBe("application/octet-stream");
    expect(download.headers.get("content-length")).toBe(String(fixture.bytes));
    expect(download.headers.get("etag")).toBe(`"${fixture.sha256}"`);
    expect(download.headers.get("x-pack-sha256")).toBe(fixture.sha256);
    expect(download.headers.get("cache-control")).toContain("max-age");

    const bytes = Buffer.from(await download.arrayBuffer());
    expect(bytes.byteLength).toBe(fixture.bytes);
    expect(packSha256(bytes)).toBe(fixture.sha256);
    expect(decodePack(bytes).rowCount).toBe(12);

    const notModified = await app.request(`/api/v1/packs/${fixture.packId}?download=1`, {
      headers: { "if-none-match": `"${fixture.sha256}"` },
    });
    expect(notModified.status).toBe(304);
    expect(await notModified.text()).toBe("");

    // Weak/listed etags are matched too (proxies rewrite strong tags freely).
    const weak = await app.request(`/api/v1/packs/${fixture.packId}?download=1`, {
      headers: { "if-none-match": `W/"${fixture.sha256}", "other"` },
    });
    expect(weak.status).toBe(304);
  });

  it("rejects traversal-looking pack ids and unknown packs", async () => {
    usePacksDir(fixtureDir);

    const traversal = await app.request(`/api/v1/packs/${encodeURIComponent("../etc/passwd")}`);
    expect(traversal.status).toBe(400);
    const traversalBody = (await traversal.json()) as { error: { code: string } };
    expect(traversalBody.error.code).toBe("VALIDATION_ERROR");

    const dotted = await app.request("/api/v1/packs/a..b");
    expect(dotted.status).toBe(400);

    const missing = await app.request("/api/v1/packs/does-not-exist");
    expect(missing.status).toBe(404);
    const missingBody = (await missing.json()) as { error: { code: string; requestId: string } };
    expect(missingBody.error.code).toBe("NOT_FOUND");
    expect(missingBody.error.requestId).toBeTruthy();

    // Metadata without the binary is a broken publish, not a 500.
    usePacksDir(orphanDir);
    const orphan = await app.request("/api/v1/packs/orphan-1d-2024-01-01_2024-01-31?download=1");
    expect(orphan.status).toBe(404);
  });

  it("serves a pack built from SQLite end to end (build → manifest → download → sha)", async () => {
    usePacksDir(builtDir);

    expect(built.rowCount).toBe(300);
    expect(built.symbols).toEqual(["600519.SH"]);
    expect(built.kind).toBe("symbol");
    expect(built.firstBar).toBe("2024-01-01");
    expect(built.lastBar).toBe("2024-10-26");

    const listed = await app.request("/api/v1/packs");
    const listBody = (await listed.json()) as { packs: PackManifestEntry[]; total: number };
    expect(listBody.total).toBe(1);
    const entry = listBody.packs[0];
    expect(entry?.packId).toBe(built.packId);
    expect(entry?.rowCount).toBe(300);
    expect(entry?.bytes).toBe(built.bytes);
    expect(entry?.asOf).toBe(built.asOf);

    const metadataResponse = await app.request(`/api/v1/packs/${built.packId}`);
    const metadata = (await metadataResponse.json()) as PackManifestEntry;
    expect(metadata.sha256).toBe(built.sha256);

    const download = await app.request(`/api/v1/packs/${built.packId}?download=1`);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-length")).toBe(String(built.bytes));
    const bytes = Buffer.from(await download.arrayBuffer());
    expect(packSha256(bytes)).toBe(built.sha256);
    expect(bytes.byteLength).toBe(built.bytes);

    // The downloaded bytes are a valid pack with the units the script promised:
    // prices in CNY (cents / 100), volume in lots (shares / lotSize).
    const pack = decodePack(bytes);
    expect(pack.rowCount).toBe(300);
    expect(pack.symbols).toEqual(["600519.SH"]);
    const bars = pack.readSymbolBars("600519.SH");
    expect(bars).toHaveLength(300);
    expect(bars[0]?.date).toBe("2024-01-01");
    expect(bars[0]?.close).toBe(1_700);
    expect(bars[0]?.volume).toBe(30_000);
    expect(bars.at(-1)?.date).toBe("2024-10-26");
  });

  it("serves a v2 daily pack end to end (build daily → manifest → download → decode)", async () => {
    usePacksDir(dailyDir);

    expect(builtDaily.kind).toBe("daily");
    expect(builtDaily.format).toBe("epochpack-daily/1");
    expect(builtDaily.rowCount).toBe(1);
    expect(builtDaily.symbols).toEqual(["600519.SH"]);

    const listed = await app.request("/api/v1/packs?kind=daily");
    const listBody = (await listed.json()) as { packs: PackManifestEntry[]; total: number };
    expect(listBody.total).toBe(1);
    const entry = listBody.packs[0];
    expect(entry?.packId).toBe(builtDaily.packId);
    expect(entry?.format).toBe("epochpack-daily/1");
    expect(entry?.kind).toBe("daily");
    expect(entry?.bytes).toBe(builtDaily.bytes);
    expect(entry?.rowCount).toBe(1);

    const metadataResponse = await app.request(`/api/v1/packs/${builtDaily.packId}`);
    expect(metadataResponse.status).toBe(200);
    const metadata = (await metadataResponse.json()) as PackManifestEntry;
    expect(metadata.sha256).toBe(builtDaily.sha256);
    expect(metadata.format).toBe("epochpack-daily/1");

    const download = await app.request(`/api/v1/packs/${builtDaily.packId}?download=1`);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-length")).toBe(String(builtDaily.bytes));
    expect(download.headers.get("content-type")).toBe("application/octet-stream");
    const bytes = Buffer.from(await download.arrayBuffer());
    expect(packSha256(bytes)).toBe(builtDaily.sha256);

    // The downloaded bytes are an EPOCHD day-major pack: no chunk headers, the
    // single bar is the 2024-06-01 close (bar index 152 → 1700 + 152).
    const pack: DailyPack = decodeDailyPack(bytes);
    // Header format string ("epochpacks-daily/1", matching the EPOCHPACK
    // namespace) differs from the sidecar's file format ("epochpack-daily/1").
    expect(pack.header.format).toBe("epochpacks-daily/1");
    expect(pack.header.day).toBe("2024-06-01");
    expect(pack.header.market).toBe("cn");
    expect(pack.symbols.map((symbol) => symbol.code)).toEqual(["600519.SH"]);
    const bar = readDailyBar(pack, "600519.SH");
    expect(bar).toMatchObject({ date: "2024-06-01", close: 1_852, volume: 30_152 });
  });

  it("is idempotent: rebuilding the same window yields the same sha256 and overwrites", async () => {
    const rebuild = await buildPack({
      db: handle.db,
      symbols: ["600519.SH"],
      from: "2024-01-01",
      to: "2024-12-31",
      outDir: builtDir,
      codec: "zstd",
      level: 3,
      log: () => {},
    });
    expect(rebuild.sha256).toBe(built.sha256);
    expect(rebuild.bytes).toBe(built.bytes);
    expect(rebuild.rowCount).toBe(built.rowCount);
  });

  it("exposes the pack routes in the OpenAPI document", () => {
    const document = app.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "Epoch API", version: "test" },
    });
    expect(document.paths).toHaveProperty("/api/v1/packs");
    expect(document.paths).toHaveProperty("/api/v1/packs/{packId}");
  });
});

describe("pack catalogue filters", () => {
  it("filters by market and kind, reporting the filtered total and newest generatedAt", async () => {
    usePacksDir(catalogDir);

    const cn = await app.request("/api/v1/packs?market=cn");
    expect(cn.status).toBe(200);
    expect(cn.headers.get("cache-control")).toContain("max-age=30");
    const cnBody = (await cn.json()) as {
      packs: PackManifestEntry[];
      total: number;
      asOf: string;
    };
    expect(cnBody.total).toBe(2);
    expect(cnBody.packs.map((pack) => pack.packId)).toEqual([
      "catalog-cn-daily",
      "catalog-cn-symbol",
    ]);
    // `asOf` is the newest `generatedAt` among the matching packs.
    expect(cnBody.asOf).toBe("2026-03-01T00:00:00.000Z");

    const cnCaseInsensitive = await app.request("/api/v1/packs?market=CN");
    expect(((await cnCaseInsensitive.json()) as { total: number }).total).toBe(2);

    const symbols = await app.request("/api/v1/packs?kind=symbol");
    const symbolsBody = (await symbols.json()) as {
      packs: PackManifestEntry[];
      total: number;
      asOf: string;
    };
    expect(symbolsBody.total).toBe(2);
    expect(symbolsBody.packs.map((pack) => pack.packId)).toEqual([
      "catalog-cn-symbol",
      "catalog-us-symbol",
    ]);
    expect(symbolsBody.asOf).toBe("2026-02-01T00:00:00.000Z");

    const combined = await app.request("/api/v1/packs?market=cn&kind=market");
    expect(((await combined.json()) as { total: number }).total).toBe(0);

    // `daily` is a kind of its own now: a v2 day-major snapshot.
    const daily = await app.request("/api/v1/packs?kind=daily");
    const dailyBody = (await daily.json()) as { packs: PackManifestEntry[]; total: number };
    expect(dailyBody.total).toBe(1);
    expect(dailyBody.packs[0]?.packId).toBe("catalog-cn-daily");
    expect(dailyBody.packs[0]?.kind).toBe("daily");
    expect(dailyBody.packs[0]?.format).toBe("epochpack-daily/1");

    // Still forward compatible: an unknown kind is ignored, not rejected.
    const unknownKind = await app.request("/api/v1/packs?kind=intraday");
    expect(((await unknownKind.json()) as { total: number }).total).toBe(4);

    const unknownMarket = await app.request("/api/v1/packs?market=zz");
    const unknownBody = (await unknownMarket.json()) as {
      packs: unknown[];
      total: number;
      asOf: string;
    };
    expect(unknownBody.total).toBe(0);
    expect(unknownBody.packs).toEqual([]);
    expect(Number.isFinite(Date.parse(unknownBody.asOf))).toBe(true);
  });

  it("applies limit after filtering and rejects out-of-range limits", async () => {
    usePacksDir(catalogDir);

    const firstPage = await app.request("/api/v1/packs?limit=2");
    const firstBody = (await firstPage.json()) as { packs: PackManifestEntry[]; total: number };
    expect(firstBody.total).toBe(4);
    expect(firstBody.packs.map((pack) => pack.packId)).toEqual([
      "catalog-cn-daily",
      "catalog-cn-symbol",
    ]);

    const maximum = await app.request("/api/v1/packs?limit=200");
    expect(((await maximum.json()) as { packs: unknown[] }).packs).toHaveLength(4);

    const filteredLimit = await app.request("/api/v1/packs?kind=symbol&limit=1");
    const filteredBody = (await filteredLimit.json()) as {
      packs: PackManifestEntry[];
      total: number;
    };
    expect(filteredBody.total).toBe(2);
    expect(filteredBody.packs).toHaveLength(1);

    for (const invalid of ["0", "201", "-1", "abc"]) {
      const response = await app.request(`/api/v1/packs?limit=${invalid}`);
      expect(response.status, `limit=${invalid}`).toBe(400);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe("VALIDATION_ERROR");
    }

    const defaulted = await app.request("/api/v1/packs");
    expect(((await defaulted.json()) as { packs: unknown[] }).packs).toHaveLength(4);
  });
});

describe("pack distribution hardening", () => {
  it("rejects encoded traversal, absolute paths and over-long pack ids", async () => {
    usePacksDir(catalogDir);

    // `%2e%2e` alone is a dot segment: the URL parser normalises it away before
    // routing (404, never touches the filesystem); embedded traversal/absolute
    // paths reach the route and fail the packId whitelist (400).
    const rejected = [
      { path: "/api/v1/packs/%2e%2e", status: 404, code: "NOT_FOUND" },
      {
        path: "/api/v1/packs/%2e%2e%2f%2e%2e%2fetc%2fpasswd",
        status: 400,
        code: "VALIDATION_ERROR",
      },
      {
        path: "/api/v1/packs/C%3A%5CWindows%5Csystem.ini",
        status: 400,
        code: "VALIDATION_ERROR",
      },
      { path: `/api/v1/packs/${"a".repeat(161)}`, status: 400, code: "VALIDATION_ERROR" },
    ];
    for (const { path, status, code } of rejected) {
      const response = await app.request(path);
      expect(response.status, path).toBe(status);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code, path).toBe(code);
    }

    // A missing PACKS_DIR is an empty catalogue and a 404 download, not a 500.
    usePacksDir(join(root, "no-such-directory"));
    const listed = await app.request("/api/v1/packs");
    expect(listed.status).toBe(200);
    expect(((await listed.json()) as { packs: unknown[]; total: number }).total).toBe(0);

    const download = await app.request("/api/v1/packs/catalog-cn-symbol?download=1");
    expect(download.status).toBe(404);
  });

  it("revalidates with 304 before reading the binary", async () => {
    usePacksDir(orphanDir);

    // The sidecar exists, the `.epochpack` does not: a matching ETag must 304
    // without ever touching the missing (or any) binary file.
    const notModified = await app.request(
      "/api/v1/packs/orphan-1d-2024-01-01_2024-01-31?download=1",
      { headers: { "if-none-match": `"${fixture.sha256}"` } },
    );
    expect(notModified.status).toBe(304);
    expect(await notModified.text()).toBe("");

    const missing = await app.request("/api/v1/packs/orphan-1d-2024-01-01_2024-01-31?download=1");
    expect(missing.status).toBe(404);
  });

  it("audits download outcomes without failing when the logger is silent", async () => {
    usePacksDir(fixtureDir);
    const headers = { "x-forwarded-for": "198.51.100.42" };

    const ok = await app.request(`/api/v1/packs/${fixture.packId}?download=1`, { headers });
    expect(ok.status).toBe(200);

    const notModified = await app.request(`/api/v1/packs/${fixture.packId}?download=1`, {
      headers: { ...headers, "if-none-match": `"${fixture.sha256}"` },
    });
    expect(notModified.status).toBe(304);

    const missing = await app.request("/api/v1/packs/does-not-exist?download=1", { headers });
    expect(missing.status).toBe(404);
  });
});

describe("pack rate limiting", () => {
  afterEach(() => {
    configurePackRateLimits();
  });

  it("returns 429 with Retry-After once the download window is exhausted", async () => {
    configurePackRateLimits({
      download: [{ limit: 2, windowMs: 60_000 }],
      metadata: [{ limit: 1, windowMs: 60_000 }],
    });
    usePacksDir(fixtureDir);
    const headers = { "x-forwarded-for": "203.0.113.7" };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await app.request(`/api/v1/packs/${fixture.packId}?download=1`, { headers });
      expect(response.status).toBe(200);
    }

    const limited = await app.request(`/api/v1/packs/${fixture.packId}?download=1`, { headers });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    const body = (await limited.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("RATE_LIMITED");
    expect(body.error.message).toBeTruthy();

    // Quota is per client, not global.
    const otherClient = await app.request(`/api/v1/packs/${fixture.packId}?download=1`, {
      headers: { "x-forwarded-for": "203.0.113.8" },
    });
    expect(otherClient.status).toBe(200);
  });

  it("limits manifest/metadata reads separately from downloads", async () => {
    configurePackRateLimits({
      download: [{ limit: 5, windowMs: 60_000 }],
      metadata: [{ limit: 1, windowMs: 60_000 }],
    });
    usePacksDir(fixtureDir);
    const headers = { "x-forwarded-for": "203.0.113.9" };

    const first = await app.request(`/api/v1/packs/${fixture.packId}`, { headers });
    expect(first.status).toBe(200);

    const limited = await app.request("/api/v1/packs", { headers });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBeTruthy();

    // The download window is untouched by metadata traffic.
    const download = await app.request(`/api/v1/packs/${fixture.packId}?download=1`, {
      headers: { "x-forwarded-for": "203.0.113.10" },
    });
    expect(download.status).toBe(200);
  });

  it("charges a list request against the manifest window exactly once", async () => {
    configurePackRateLimits({
      download: [{ limit: 5, windowMs: 60_000 }],
      metadata: [{ limit: 2, windowMs: 60_000 }],
    });
    usePacksDir(fixtureDir);
    const headers = { "x-forwarded-for": "203.0.113.11" };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await app.request("/api/v1/packs", { headers });
      expect(response.status).toBe(200);
    }

    const limited = await app.request("/api/v1/packs", { headers });
    expect(limited.status).toBe(429);
  });
});
