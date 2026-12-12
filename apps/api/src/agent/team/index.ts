/**
 * Adversarial multi-agent research team.
 *
 * Six isolated roles (proposer, implementer, critic, replicator, factChecker,
 * portfolioManager) run through injected human gates. All model access goes
 * through the `RoleRunner` interface, so the pipeline is testable without a
 * provider and the only layer to replace for real models is
 * `createAgentRoleRunner`. Minority opinions of the adjudicating roles are kept
 * in `TeamRunResult.dissent` as audit evidence.
 */

export * from "./mock";
export * from "./orchestrator";
export * from "./persistence";
export * from "./roles";
export * from "./runs";
export * from "./types";
