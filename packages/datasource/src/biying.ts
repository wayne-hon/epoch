import { isLargeFeed } from "./biying-schedule";
import { DatasourceError, type DatasourceErrorCode } from "./errors";
import type { FetchResponseLike } from "./transport";

// Only closed, platform-owned labels may leave this module. The vendor may echo
// the entire request path in message, reason, or a separate licence field.
export function biyingBusinessError(
  code: number,
  message: string | undefined,
  endpointId: string,
  httpStatus?: number,
) {
  let category: DatasourceErrorCode = "decode_error";
  let reason = "unexpected_response";
  if (code === 108) {
    category = "upstream_blocked";
    reason = "entitlement_denied";
  } else if (code === 400 || code === 422) {
    category = "invalid_params";
    reason = "vendor_parameters";
  } else if (code === 429) {
    category = "rate_limited";
    reason = "vendor_limit";
  } else if (code === 401 || code === 403 || code === 404) {
    const licence = /licen[cs]e|证书|授权码/i.test(message ?? "");
    const denied = code === 403 || /权限|未开通|forbidden/i.test(message ?? "");
    if (licence || denied || code === 401) {
      category = "upstream_blocked";
      reason = denied ? "entitlement_denied" : "licence_rejected";
    } else {
      category = "http_error";
      reason = /数据不存在|暂无数据|no data/i.test(message ?? "") ? "data_missing" : "not_found";
    }
  } else if (code >= 500 && code < 600) {
    category = "network_error";
    reason = "vendor_unavailable";
  }
  return new DatasourceError(
    category,
    `Endpoint "${endpointId}" rejected by Biying (code ${code}, ${reason}). No licence is echoed.`,
    { httpStatus, issues: [reason] },
  );
}

export function assertNoBiyingEnvelopeError(
  record: Record<string, unknown>,
  endpointId: string,
  status?: number,
) {
  const code = Number(record.code);
  if (!Number.isInteger(code) || code === 0 || code === 200) return;
  throw biyingBusinessError(
    code,
    typeof record.message === "string" ? record.message : undefined,
    endpointId,
    status,
  );
}

/** Large shareholder lists have no server paging. Stop at a complete JSON element,
 * never at a byte boundary. The prefix is not a claim about the full dataset. */
export async function readBiyingPrefix(stream: ReadableStream<Uint8Array>, limit: number) {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "",
    bytes = 0,
    depth = 0,
    quoted = false,
    escaped = false,
    seen = 0,
    array = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { body: JSON.parse(text + decoder.decode()) as unknown, prefixOnly: false };
      bytes += value.byteLength;
      if (bytes > 16 * 1024 * 1024) throw new Error("Document read limit");
      const start = text.length;
      text += decoder.decode(value, { stream: true });
      for (let i = start; i < text.length; i++) {
        const c = text[i];
        if (quoted) {
          if (escaped) escaped = false;
          else if (c === "\\") escaped = true;
          else if (c === '"') quoted = false;
          continue;
        }
        if (c === '"') quoted = true;
        else if (c === "[" || c === "{") {
          if (!depth) array = c === "[";
          depth++;
        } else if (c === "]" || c === "}") depth--;
        else if (c === "," && array && depth === 1 && ++seen === limit)
          return { body: JSON.parse(`${text.slice(0, i)}]`) as unknown, prefixOnly: true };
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** Read exactly once, before endpoint-specific wrappers can obscure error envelopes. */
export async function biyingResponse(
  response: FetchResponseLike,
  id: string,
  limit?: number,
): Promise<FetchResponseLike> {
  const { status, ok } = response;
  if (!ok && ![400, 401, 403, 404, 422, 429].includes(status)) return response;
  let body: unknown;
  let prefixOnly = false;
  try {
    if (ok && response.body && limit && isLargeFeed(id)) {
      ({ body, prefixOnly } = await readBiyingPrefix(response.body, limit));
    } else body = await response.json();
  } catch {
    if (!ok) return response;
    throw new DatasourceError("decode_error", `Endpoint "${id}" did not return valid JSON.`, {
      httpStatus: status,
    });
  }
  const record =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  if (!ok)
    throw biyingBusinessError(
      status,
      typeof record.message === "string" ? record.message : undefined,
      id,
      status,
    );
  assertNoBiyingEnvelopeError(record, id, status);
  return {
    ok,
    status,
    url: response.url,
    headers: response.headers,
    prefixOnly,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}
