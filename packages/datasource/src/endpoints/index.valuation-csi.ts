import { z } from "zod";
import { defineEndpoint } from "../definition";
import { upstreamHeaders } from "./shared";

/**
 * CSI index valuation-indicator workbook — reachability + integrity probe only.
 *
 * Upstream is the legacy BIFF `.xls` download published next to the constituent
 * weights: `…/autofile/indicator/<code>indicator.xls`. Reading PE/PB/dividend
 * fields would drag an xls parser into the interface layer, so this endpoint
 * deliberately stops at "the file is there and is a real spreadsheet": byte
 * count, OLE2 magic (`D0 CF 11 E0`) and the index code recovered from the
 * workbook's own embedded document name (`<code>indicator.xls`, a BIFF Root
 * Entry string). Field parsing is follow-up work, tracked rather than faked.
 *
 * An HTML/XML error page served with HTTP 200 starts with `<` (0x3c) and is
 * rejected as `decode_error` — the exact trap the old `oss-cn-shanghai` host set.
 */

const CSI_INDICATOR_BASE =
  "https://oss-ch.csindex.com.cn/static/html/csindex/public/uploads/file/autofile/indicator";

/** Six-digit CSI index code, e.g. 000300 (沪深300) or 000905 (中证500). */
const params = z.object({
  indexCode: z
    .string()
    .regex(/^\d{6}$/, "indexCode must be six digits, e.g. 000300")
    .default("000300"),
});

const response = z.object({
  /** Read back from the workbook's embedded filename — not echoed from params. */
  indexCode: z.string().regex(/^\d{6}$/),
  /** Downloaded size; >0 is the reachability assertion. */
  bytes: z.number().int().positive(),
  contentType: z.string().nullable(),
});

/** First bytes plus the whole body, enough to identify the container and its name. */
interface BinaryHead {
  byteLength: number;
  contentType: string | null;
  bytes: Uint8Array;
}

const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0] as const;
/** BIFF stores the workbook's document name as an OLE2 directory entry string. */
const DOCUMENT_NAME_SUFFIX = "indicator.xls";

/**
 * Recover `<code>` from the ASCII `"<code>indicator.xls"` document name inside
 * the OLE2 container. Scanning 8KB is cheap and far more honest than echoing the
 * request parameter into a payload that claims to describe downloaded bytes.
 */
export function extractEmbeddedIndexCode(bytes: Uint8Array): string | undefined {
  const suffix = [...DOCUMENT_NAME_SUFFIX].map((character) => character.charCodeAt(0));
  const limit = bytes.length - suffix.length;
  for (let start = 0; start <= limit; start += 1) {
    let matches = true;
    for (let offset = 0; offset < suffix.length; offset += 1) {
      if (bytes[start + offset] !== suffix[offset]) {
        matches = false;
        break;
      }
    }
    if (!matches) continue;
    if (start < 6) return undefined;
    let code = "";
    for (let index = start - 6; index < start; index += 1) {
      const byte = bytes[index];
      if (byte === undefined || byte < 0x30 || byte > 0x39) {
        code = "";
        break;
      }
      code += String.fromCharCode(byte);
    }
    if (code.length === 6) return code;
  }
  return undefined;
}

function hexMagic(bytes: Uint8Array): string {
  return Array.from(bytes.subarray(0, 4))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join(" ");
}

export const indexValuationCsiEndpoint = defineEndpoint({
  id: "cn.index.valuation.csi",
  title: "中证指数估值指标文件（下载可达性/完整性）",
  category: "index",
  provider: "csi",
  sourceUrl: `${CSI_INDICATOR_BASE}/000300indicator.xls`,
  params,
  sampleParams: { indexCode: "000300" },
  response,
  rateLimitClass: "none",
  cacheTtlSec: 86_400,
  authRequired: false,
  tier: "certified",
  notes:
    "中证指数官网 indicator xls（旧版 BIFF/OLE2，含 PE/PB/股息率等估值指标）：本接口**只校验可达性**——字节数 >0、OLE2 签名 D0CF11E0、内嵌文件名 `<code>indicator.xls` 回读指数代码，不解析指标字段（xls 解析留后续，避免把 xls 依赖塞进接口层）。indexCode 省略时默认 000300；文件按指数发布，缓存 24h。若上游返回 HTML/XML 错误页（HTTP 200 但首字节 `<`）→ decode_error；非 OLE2 容器 → decode_error。2026-12-03 实测：000300indicator.xls 8192 bytes、application/vnd.ms-excel、~120ms；000905 同为 8192 bytes。",
  buildRequest: (values) => {
    // Validated params always carry the default; this keeps a direct
    // `buildRequest({})` (examples, ad-hoc tooling) from requesting
    // `undefinedindicator.xls`.
    const indexCode = typeof values.indexCode === "string" ? values.indexCode : "000300";
    return {
      url: `${CSI_INDICATOR_BASE}/${encodeURIComponent(indexCode)}indicator.xls`,
      headers: upstreamHeaders("https://www.csindex.com.cn/"),
    };
  },
  read: async (fetchResponse) => {
    if (typeof fetchResponse.arrayBuffer !== "function") {
      throw new Error("transport cannot read a binary body (arrayBuffer() is unavailable)");
    }
    const buffer = await fetchResponse.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    return {
      byteLength: bytes.byteLength,
      contentType: fetchResponse.headers?.get("content-type") ?? null,
      bytes,
    } satisfies BinaryHead;
  },
  parse: (raw) => {
    const head = raw as BinaryHead;
    if (!head || typeof head.byteLength !== "number" || !(head.bytes instanceof Uint8Array)) {
      throw new Error("upstream binary head is malformed");
    }
    if (head.byteLength === 0) {
      throw new Error("upstream returned an empty file (0 bytes)");
    }
    const [b0, b1, b2, b3] = head.bytes;
    if (b0 === 0x3c) {
      // "<": XML/HTML error envelope served with a 2xx status by the CDN.
      throw new Error("upstream returned markup instead of a spreadsheet (likely an error page)");
    }
    if (
      b0 !== OLE2_MAGIC[0] ||
      b1 !== OLE2_MAGIC[1] ||
      b2 !== OLE2_MAGIC[2] ||
      b3 !== OLE2_MAGIC[3]
    ) {
      throw new Error(
        `upstream is not an OLE2/xls workbook (magic ${hexMagic(head.bytes) || "empty"})`,
      );
    }
    const indexCode = extractEmbeddedIndexCode(head.bytes);
    if (!indexCode) {
      throw new Error(
        "xls workbook does not embed an identifiable '<code>indicator.xls' document name",
      );
    }
    return { indexCode, bytes: head.byteLength, contentType: head.contentType };
  },
});
