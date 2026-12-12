import { z } from "zod";
import { defineEndpoint } from "../definition";
import { upstreamHeaders } from "./shared";

/**
 * CSI index constituent weights — reachability + integrity probe only.
 *
 * The upstream is a legacy BIFF `.xls` download (`closeweight/<code>closeweight.xls`).
 * Reading it would drag an xls parser into the datasource layer, so this
 * endpoint deliberately stops at "the file is there and looks like a real
 * spreadsheet": byte count plus magic-number detection. The parse step is
 * tracked as follow-up work, not faked.
 *
 * OLE2/BIFF magic `D0 CF 11 E0` (xls) and ZIP magic `50 4B` (xlsx) are the only
 * two accepted signatures; an XML/HTML error page (`<`) is a fail, which is
 * exactly the trap the previous `oss-cn-shanghai` URL fell into (HTTP 403 body).
 */

const CSI_OSS_BASE =
  "https://oss-ch.csindex.com.cn/static/html/csindex/public/uploads/file/autofile/closeweight";

/** 6-digit CSI index code, e.g. 000300 (沪深300) or 000905 (中证500). */
const params = z.object({
  indexCode: z
    .string()
    .regex(/^\d{6}$/, "indexCode must be six digits, e.g. 000300")
    .default("000300"),
});

const response = z.object({
  /** Downloaded size; >0 is the reachability assertion. */
  bytes: z.number().int().positive(),
  contentType: z.string().nullable(),
  format: z.enum(["xls", "xlsx", "unknown"]),
});

/** First bytes of the body, enough to identify the container. */
interface BinaryHead {
  byteLength: number;
  contentType: string | null;
  magic: number[];
}

export const indexConstituentsEndpoint = defineEndpoint({
  id: "cn.index.constituents",
  title: "中证指数成分股权重（下载可达性/完整性）",
  category: "index",
  provider: "csi",
  sourceUrl: `${CSI_OSS_BASE}/000300closeweight.xls`,
  params,
  sampleParams: { indexCode: "000300" },
  response,
  rateLimitClass: "none",
  cacheTtlSec: 86_400,
  authRequired: false,
  tier: "certified",
  notes:
    "中证指数官网 closeweight xls（旧版 BIFF/OLE2）。本接口只校验可达性 + 字节数 + 容器签名，不解析权重（xls 解析留后续，避免把 xls 依赖塞进接口层）；format=unknown 表示既不是 OLE2 也不是 ZIP。旧域名 csi-web-dev.oss-cn-shanghai… 已 403，本条用的是 oss-ch.csindex.com.cn。",
  buildRequest: (values) => ({
    url: `${CSI_OSS_BASE}/${encodeURIComponent(String(values.indexCode))}closeweight.xls`,
    headers: upstreamHeaders("https://www.csindex.com.cn/"),
  }),
  read: async (fetchResponse) => {
    if (typeof fetchResponse.arrayBuffer !== "function") {
      throw new Error("transport cannot read a binary body (arrayBuffer() is unavailable)");
    }
    const buffer = await fetchResponse.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    return {
      byteLength: bytes.byteLength,
      contentType: fetchResponse.headers?.get("content-type") ?? null,
      magic: Array.from(bytes.subarray(0, 4)),
    } satisfies BinaryHead;
  },
  parse: (raw) => {
    const head = raw as BinaryHead;
    if (!head || typeof head.byteLength !== "number") {
      throw new Error("upstream binary head is malformed");
    }
    const [b0, b1, b2, b3] = head.magic;
    if (b0 === 0x3c) {
      // "<": XML/HTML error envelope served with a 2xx status by the CDN.
      throw new Error("upstream returned markup instead of a spreadsheet (likely an error page)");
    }
    const format: z.infer<typeof response>["format"] =
      b0 === 0xd0 && b1 === 0xcf && b2 === 0x11 && b3 === 0xe0
        ? "xls"
        : b0 === 0x50 && b1 === 0x4b
          ? "xlsx"
          : "unknown";
    return { bytes: head.byteLength, contentType: head.contentType, format };
  },
});
