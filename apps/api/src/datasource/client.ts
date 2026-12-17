import {
  createDatasourceClient,
  createHostGovernor,
  registerBuiltinEndpoints,
} from "@epoch/datasource";

// One process, one quota: market views, research, jobs and the catalogue must
// share in-flight requests, the TTL cache and the same host governor.
registerBuiltinEndpoints();
export const marketGovernor = createHostGovernor();
export const marketData = createDatasourceClient({ governor: marketGovernor });
