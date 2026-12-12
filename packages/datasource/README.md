# @epoch/datasource

The datasource interface layer: a **registry** (whitelist), **catalog**
(search), **probe** (tiering) and **TTL cache with in-flight coalescing**
around one `DatasourceClient` entry point.

Patterns absorbed from [AKTools](https://github.com/akfamily/aktools)'s thin
FastAPI layer (`catalog.py` / `fetch.py` / `cache.py`): descriptors are data,
execution is explicit, only registered interfaces can run, push2-class upstreams
are probed serially with a cooldown, and identical concurrent reads collapse to
one upstream call. Nothing Python-specific was copied.

## Public surface

Everything is exported from `src/index.ts` (the package's only entry):

- **Definition**: `defineEndpoint`, `EndpointDefinition`, `EndpointDefinitionInput`,
  `describeEndpoint`, `countRows`, `endpointParamsJsonSchema`, the zod enums
  (`EndpointCategorySchema`, `EndpointProviderSchema`, `EndpointTierSchema`,
  `RateLimitClassSchema`) and their const arrays.
- **Registry**: `EndpointRegistry`, `endpointRegistry`, `registerEndpoint(s)`,
  `getEndpoint`, `listEndpoints`, `assertRunnable`, `setEndpointTier`,
  `EndpointQuery`, `RunnableEndpoint`.
- **Probe**: `probeEndpoint`, `probeAll`, `summariseProbes`,
  `DEFAULT_SLOW_LATENCY_MS`, `DEFAULT_PROBE_COOLDOWN_MS`.
- **Cache**: `TtlCache`, `endpointCacheKey`.
- **Execute**: `executeEndpoint` (params → request → decode → normalise →
  validate), `DEFAULT_TIMEOUT_MS`.
- **Client**: `DatasourceClient`, `createDatasourceClient`.
- **Transport**: `FetchLike`, `FetchResponseLike` (narrow structural types, no
  DOM lib).
- **Errors**: `DatasourceError` with a closed `code` set.

Tier semantics: `certified` runs normally, `probation` runs but the result is
marked (`probation: true` / `notice`), `blocked` is refused with
`blocked_endpoint`. `assertRunnable` is the only gate.

## Adding an interface (3 steps)

1. **Declare it** in `src/endpoints/<slug>.ts`:

   ```ts
   import { z } from "zod";
   import { defineEndpoint } from "../index"; // or "../definition"

   export const cnEquityDaily = defineEndpoint({
     id: "cn.equity.daily",          // dotted, lower-case, stable
     title: "A-share daily bars",
     category: "equity",
     provider: "eastmoney",
     sourceUrl: "https://push2his.eastmoney.com/api/qt/stock/kline/get",
     params: z.object({ symbol: z.string().min(1) }),
     sampleParams: { symbol: "600519.SH" }, // must parse as params
     response: z.object({ symbol: z.string(), bars: z.array(z.object({ /* ... */ })) }),
     rateLimitClass: "eastmoney_push2",
     cacheTtlSec: 60,
     authRequired: false,
     tier: "probation",
     notes: "前复权，除权后追溯重算，非 PIT。",
     buildRequest: (params) => ({ url: `...?symbol=${encodeURIComponent(String(params.symbol))}` }),
     // optional: read (non-JSON body), parse (vendor → normalised), rows (probe count)
   });
   ```

2. **Register it** by appending to `builtinEndpoints` in `src/endpoints/index.ts`
   and calling `registerBuiltinEndpoints()` once at process start (API layer).

3. **Probe it** with an injected transport (never from a unit test), then record
   the verdict:

   ```ts
   const results = await probeAll([cnEquityDaily], { fetchImpl: fetch });
   const summary = summariseProbes(results);
   setEndpointTier(cnEquityDaily.id, summary.rows[0]!.recommendedTier);
   // keep `notes` honest about what the probe observed (units, PIT, bans).
   ```

## Running an interface

```ts
const client = createDatasourceClient({ fetchImpl: fetch });
const run = await client.run("cn.equity.daily", { symbol: "600519.SH" });
// run.data (validated), run.tier, run.probation, run.source ("upstream" | "cache" | "inflight")
```

Tests inject `fetchImpl` and a fake `now`, so the suite is network-free.

## Commands

```bash
pnpm --filter @epoch/datasource typecheck
pnpm --filter @epoch/datasource test
```
