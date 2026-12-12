import { describe, expect, it } from "vitest";
import { describeEndpoint } from "../definition";
import { builtinEndpoints } from "../endpoints";
import {
  annotateEndpoint,
  annotateEndpoints,
  BUILTIN_VENDORS,
  defaultVendorEnv,
  disabledVendorIds,
  ENDPOINT_ANNOTATIONS,
  getVendor,
  isKnownVendor,
  listVendors,
  parseVendorList,
  priorityVendorIds,
  resolveVendorStatus,
  TUSHARE_TOKEN_ENV,
  VENDOR_DISABLE_ENV,
  VENDOR_PRIORITY_ENV,
  type Vendor,
  type VendorEnv,
  vendorIdOf,
  vendorIsUsable,
  vendorMissingEnv,
  vendorOf,
  vendorOrder,
  vendorState,
  vendorStates,
} from "../vendors";
import { dailyEndpoint, expectDatasourceError } from "./helpers";

/**
 * Vendor metadata tests: the layer that makes a paid source replaceable.
 *
 * Everything here is pure data resolution — no registry execution, no network.
 */

const TOKEN: VendorEnv = { [TUSHARE_TOKEN_ENV]: "test-token" };
const NO_TOKEN: VendorEnv = {};

describe("built-in vendor catalog", () => {
  it("declares free public feeds and one paid placeholder", () => {
    const vendors = listVendors(NO_TOKEN);
    const byId = new Map(vendors.map((vendor) => [vendor.id, vendor]));

    expect(byId.get("eastmoney")?.costTier).toBe("free");
    expect(byId.get("eastmoney")?.status).toBe("active");
    expect(byId.get("tencent")?.costTier).toBe("free");
    expect(byId.get("sina")?.costTier).toBe("free");

    const tushare = byId.get("tushare");
    expect(tushare).toMatchObject({
      costTier: "paid",
      requiresEnv: [TUSHARE_TOKEN_ENV],
    });
    // No token → not usable; the status contract has no "unconfigured" state,
    // so missing credentials resolve to `disabled` and `vendorStates` names them.
    expect(tushare?.status).toBe("disabled");
    expect(vendorMissingEnv(tushare as Vendor, NO_TOKEN)).toEqual([TUSHARE_TOKEN_ENV]);
    expect(vendorIsUsable(tushare as Vendor, NO_TOKEN)).toBe(false);
  });

  it("promotes a paid vendor to `configured` once its credentials exist", () => {
    const tushare = getVendor("tushare", TOKEN);
    expect(tushare?.status).toBe("configured");
    expect(vendorIsUsable(tushare as Vendor, TOKEN)).toBe(true);
    expect(vendorMissingEnv(tushare as Vendor, TOKEN)).toEqual([]);
  });

  it("treats blank credentials as missing", () => {
    const blank = getVendor("tushare", { [TUSHARE_TOKEN_ENV]: "   " });
    expect(blank?.status).toBe("disabled");
  });

  it("lets VENDOR_DISABLE win over a present credential", () => {
    const env: VendorEnv = { ...TOKEN, [VENDOR_DISABLE_ENV]: "tushare, tencent" };
    expect(disabledVendorIds(env)).toEqual(new Set(["tushare", "tencent"]));
    expect(getVendor("tushare", env)?.status).toBe("disabled");
    expect(getVendor("tencent", env)?.status).toBe("disabled");
    expect(getVendor("sina", env)?.status).toBe("active");
  });

  it("reports readiness detail through vendorStates", () => {
    const states = vendorStates(NO_TOKEN);
    const tushare = states.find((state) => state.id === "tushare");
    expect(tushare).toMatchObject({
      usable: false,
      missingEnv: [TUSHARE_TOKEN_ENV],
      disabledByEnv: false,
    });
    const eastmoney = states.find((state) => state.id === "eastmoney");
    expect(eastmoney).toMatchObject({ usable: true, missingEnv: [], disabledByEnv: false });
  });

  it("resolves an explicitly disabled vendor even when it declares `active`", () => {
    const vendor: Vendor = { id: "solo", name: "Solo", costTier: "free", status: "active" };
    expect(resolveVendorStatus(vendor, {})).toBe("active");
    expect(resolveVendorStatus(vendor, { [VENDOR_DISABLE_ENV]: "solo" })).toBe("disabled");
  });

  it("keeps an explicit `disabled` vendor disabled regardless of env", () => {
    const vendor: Vendor = {
      id: "retired",
      name: "Retired",
      costTier: "free",
      status: "disabled",
    };
    expect(resolveVendorStatus(vendor, {})).toBe("disabled");
    expect(vendorState(vendor, {}).usable).toBe(false);
  });
});

describe("vendor ordering", () => {
  it("defaults to the product vendor order, Biying first", () => {
    const order = vendorOrder({});
    // Policy (2026-12-07): Biying is the primary source, Fuyao the second paid
    // option; the licensed paid placeholder (tushare) and the free feeds follow.
    expect(order.slice(0, 2)).toEqual(["biying", "fuyao"]);
    const rest = order.slice(2);
    expect(rest.length).toBeGreaterThan(0);
    // Every remaining vendor keeps a deterministic, unique position.
    expect(new Set(order).size).toBe(order.length);
    for (const vendor of BUILTIN_VENDORS) {
      if (vendor.id === "biying" || vendor.id === "fuyao") continue;
      expect(order.indexOf(vendor.id)).toBeGreaterThan(1);
    }
  });

  it("honours VENDOR_PRIORITY before the default order", () => {
    const order = vendorOrder({ [VENDOR_PRIORITY_ENV]: "sina,tencent" });
    expect(order.slice(0, 2)).toEqual(["sina", "tencent"]);
    // Vendors not named explicitly keep the default order after the explicit ones.
    expect(order).toContain("tushare");
    expect(order.indexOf("tushare")).toBeGreaterThan(order.indexOf("tencent"));
  });

  it("parses comma/whitespace separated lists, lower-casing and de-duplicating", () => {
    expect(parseVendorList(" Sina , TENCENT,sina,, ")).toEqual(["sina", "tencent"]);
    expect(parseVendorList(undefined)).toEqual([]);
    expect(priorityVendorIds({ [VENDOR_PRIORITY_ENV]: "sina,tencent" })).toEqual([
      "sina",
      "tencent",
    ]);
  });

  it("knows its catalog and ignores unknown vendor ids", () => {
    expect(isKnownVendor("tushare")).toBe(true);
    expect(isKnownVendor("nasdaq-direct")).toBe(false);
    expect(getVendor("nasdaq-direct", {})).toBeUndefined();
  });

  it("defaults to the process environment when no env is injected", () => {
    // Reading `process.env` must not throw in any supported runtime.
    expect(Array.isArray(listVendors())).toBe(true);
    expect(typeof defaultVendorEnv()).toBe("object");
  });
});

describe("endpoint annotations", () => {
  it("annotates every built-in endpoint with a vendor and one capability", () => {
    expect(builtinEndpoints.length).toBeGreaterThanOrEqual(16);
    for (const definition of builtinEndpoints) {
      expect(definition.vendor, definition.id).toBeTruthy();
      expect(definition.capability, definition.id).toMatch(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
      // The declared vendor must be part of the catalog (no typo can leak in).
      expect(isKnownVendor(definition.vendor as string), definition.id).toBe(true);
    }
  });

  it("maps the documented legacy ids to their vendors", () => {
    expect(vendorIdOf("cn.equity.daily")).toBe("eastmoney");
    expect(vendorIdOf("cn.equity.daily_tx")).toBe("tencent");
    expect(vendorIdOf("cn.equity.kline_sina")).toBe("sina");
    expect(vendorIdOf("cn.equity.daily_tushare")).toBe("tushare");
    expect(vendorIdOf("cn.unknown.id")).toBeUndefined();
  });

  it("returns resolved vendor metadata for an endpoint", () => {
    expect(vendorOf("cn.equity.daily", { env: NO_TOKEN })).toMatchObject({
      id: "eastmoney",
      costTier: "free",
    });
    // A paid endpoint without credentials reports the vendor as disabled, not
    // as a free source: cost/readiness must not be confused.
    expect(vendorOf("cn.equity.daily_tushare", { env: NO_TOKEN })).toMatchObject({
      id: "tushare",
      costTier: "paid",
      status: "disabled",
    });
    expect(vendorOf("cn.equity.daily_tushare", { env: TOKEN })?.status).toBe("configured");
    expect(vendorOf("cn.unknown.id")).toBeUndefined();
  });

  it("prefers an explicit definition field over the central annotation table", () => {
    const definition = dailyEndpoint({ vendor: "tencent", capability: "equity.daily.cn" });
    expect(vendorIdOf(definition.id, { annotations: ENDPOINT_ANNOTATIONS })).toBeUndefined();
    // A custom definition keeps its own vendor; annotation is additive metadata.
    const annotated = annotateEndpoint(definition);
    expect(annotated.vendor).toBe("tencent");
    expect(annotated.capability).toBe("equity.daily.cn");
  });

  it("is idempotent and leaves unannotated endpoints untouched", () => {
    const custom = dailyEndpoint({ id: "test.custom.thing" });
    const once = annotateEndpoint(custom);
    expect(once).toBe(custom);
    expect(once.vendor).toBeUndefined();
    expect(once.capability).toBeUndefined();

    const [annotated] = annotateEndpoints([
      builtinEndpoints[0] as (typeof builtinEndpoints)[number],
    ]);
    expect(annotateEndpoint(annotated as NonNullable<typeof annotated>)).toBe(annotated);
  });

  it("keeps the serialisable summary backwards compatible when unannotated", () => {
    const summary = describeEndpoint(dailyEndpoint({ id: "test.plain.endpoint" }));
    expect("capability" in summary).toBe(false);
    expect("vendor" in summary).toBe(false);

    const annotated = describeEndpoint(
      dailyEndpoint({
        id: "test.annotated.endpoint",
        vendor: "sina",
        capability: "quote.snapshot.cn",
      }),
    );
    expect(annotated.capability).toBe("quote.snapshot.cn");
    expect(annotated.vendor).toBe("sina");
  });

  it("validates annotation fields at definition time", () => {
    const badCapability = expectDatasourceError(
      () => dailyEndpoint({ capability: "Equity Daily" }),
      "invalid_definition",
    );
    expect(badCapability.issues?.some((issue) => issue.startsWith("capability"))).toBe(true);

    const badVendor = expectDatasourceError(
      () => dailyEndpoint({ vendor: "East Money" }),
      "invalid_definition",
    );
    expect(badVendor.issues?.some((issue) => issue.startsWith("vendor"))).toBe(true);
  });

  it("keeps the central table and the annotated catalog in sync", () => {
    for (const definition of builtinEndpoints) {
      const annotation = ENDPOINT_ANNOTATIONS[definition.id];
      expect(annotation, definition.id).toBeDefined();
      expect(definition.vendor).toBe(annotation?.vendor);
      expect(definition.capability).toBe(annotation?.capability);
    }
  });
});
