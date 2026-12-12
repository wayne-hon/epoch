import { describe, expect, it } from "vitest";
import {
  canTransition,
  DEFAULT_DEMOTION_GATES,
  DEFAULT_PROMOTION_GATES,
  demotionDecision,
  type GraveyardRecord,
  graveyardFor,
  graveyardKey,
  newStrategyVersion,
  promotionDecision,
  registerGraveyardRecord,
  retirementReason,
  STRATEGY_STATES,
  STRATEGY_TRANSITIONS,
  type StrategyMetrics,
  type StrategyState,
  transitionStrategy,
} from "./lifecycle";

const goodMetrics: StrategyMetrics = {
  sharpe: 1.5,
  dsr: 0.97,
  pbo: 0.2,
  netReturn: 0.08,
  paperDays: 65,
  fillRate: 0.97,
  slippageMultiple: 1.15,
};

describe("strategy state machine", () => {
  it("walks the promotion path one level at a time", () => {
    expect(STRATEGY_STATES).toEqual(["draft", "probation", "active", "weighted", "retired"]);

    let state: StrategyState = "draft";
    for (const next of ["probation", "active", "weighted"] as const) {
      const transition = transitionStrategy(state, next);
      expect(transition.ok).toBe(true);
      expect(transition.state).toBe(next);
      state = next;
    }
    expect(transitionStrategy(state, "retired").ok).toBe(true);
  });

  it("rejects skipped promotions and keeps the state unchanged", () => {
    const skipped = transitionStrategy("draft", "active");
    expect(skipped.ok).toBe(false);
    expect(skipped.state).toBe("draft");
    expect(skipped.error).toContain("非法迁移");
    expect(canTransition("draft", "active")).toBe(false);
    expect(canTransition("active", "probation")).toBe(true);
    expect(STRATEGY_TRANSITIONS.retired).toEqual([]);
  });

  it("treats retired as terminal; only a new version can restart", () => {
    const revival = transitionStrategy("retired", "draft");
    expect(revival.ok).toBe(false);
    expect(revival.error).toContain("新版本");

    const next = newStrategyVersion({ strategyId: "momentum", version: 2, state: "retired" });
    expect(next).toEqual({ strategyId: "momentum", version: 3, state: "draft" });
    expect(() =>
      newStrategyVersion({ strategyId: "momentum", version: 2, state: "active" }),
    ).toThrow(RangeError);
  });
});

describe("promotionDecision (GATE 01/02/03)", () => {
  it("ships the gate defaults from the playbook", () => {
    expect(DEFAULT_PROMOTION_GATES.minSharpe).toBe(1.2);
    expect(DEFAULT_PROMOTION_GATES.minDsr).toBe(0.95);
    expect(DEFAULT_PROMOTION_GATES.maxPbo).toBe(0.3);
    expect(DEFAULT_PROMOTION_GATES.minPaperDays).toBe(60);
    expect(DEFAULT_PROMOTION_GATES.minFillRate).toBe(0.95);
    expect(DEFAULT_PROMOTION_GATES.maxSlippageMultiple).toBe(1.5);
    expect(DEFAULT_PROMOTION_GATES.minLiveDays).toBe(60);
    expect(DEFAULT_PROMOTION_GATES.maxDrawdownMultiple).toBe(1.3);
  });

  it("promotes probation → active only when paper metrics pass", () => {
    const pass = promotionDecision(goodMetrics, {}, "probation");
    expect(pass.ok).toBe(true);
    expect(pass.to).toBe("active");
    expect(pass.stage).toBe("paper");

    const fail = promotionDecision({ ...goodMetrics, pbo: 0.45 }, {}, "probation");
    expect(fail.ok).toBe(false);
    expect(fail.to).toBe("probation");
    expect(fail.failures.map((failure) => failure.code)).toContain("pbo");
  });

  it("fails closed when paper metrics are missing", () => {
    const decision = promotionDecision(
      { sharpe: 1.5, dsr: 0.97, pbo: 0.2, netReturn: 0.08 },
      {},
      "probation",
    );
    expect(decision.ok).toBe(false);
    const missing = decision.failures.filter((failure) => failure.code === "missing-metric");
    expect(missing.length).toBe(3);
    expect(missing.map((failure) => failure.stage)).toEqual(["paper", "paper", "paper"]);
  });

  it("promotes active → weighted against small-capital gates", () => {
    const pass = promotionDecision(
      {
        ...goodMetrics,
        liveDays: 65,
        maxDrawdown: 0.1,
        backtestMaxDrawdown: 0.08,
      },
      {},
      "active",
    );
    expect(pass.ok).toBe(true);
    expect(pass.to).toBe("weighted");
    expect(pass.stage).toBe("small-capital");

    const fail = promotionDecision(
      {
        ...goodMetrics,
        liveDays: 65,
        maxDrawdown: 0.15,
        backtestMaxDrawdown: 0.08,
      },
      {},
      "active",
    );
    expect(fail.ok).toBe(false);
    expect(fail.failures.map((failure) => failure.code)).toContain("drawdown-multiple");
  });

  it("has nowhere to promote from weighted or retired", () => {
    const top = promotionDecision(goodMetrics, {}, "weighted");
    expect(top.ok).toBe(false);
    expect(top.reasons.join(" ")).toContain("最高档");

    const dead = promotionDecision(goodMetrics, {}, "retired");
    expect(dead.ok).toBe(false);
    expect(dead.reasons.join(" ")).toContain("退役");
  });
});

describe("demotionDecision", () => {
  it("demotes one level on alpha decay or drawdown multiple", () => {
    const decay = demotionDecision({ rollingSharpeRatio: 0.4 }, {}, "weighted");
    expect(decay.ok).toBe(true);
    expect(decay.to).toBe("active");
    expect(decay.severity).toBe("decay");

    const drawdown = demotionDecision({ drawdownMultiple: 1.8 }, {}, "active");
    expect(drawdown.ok).toBe(true);
    expect(drawdown.to).toBe("probation");
    expect(drawdown.severity).toBe("decay");

    expect(DEFAULT_DEMOTION_GATES.maxDrawdownMultiple).toBe(1.3);
  });

  it("keeps a healthy strategy untouched", () => {
    const hold = demotionDecision(
      { rollingSharpeRatio: 0.9, drawdownMultiple: 1.1 },
      {},
      "weighted",
    );
    expect(hold.ok).toBe(false);
    expect(hold.to).toBe("weighted");
    expect(hold.severity).toBe("none");
  });

  it("retires a probation strategy whose data or execution is compromised", () => {
    const data = demotionDecision({ dataIntegrity: false }, {}, "probation");
    expect(data.ok).toBe(true);
    expect(data.to).toBe("retired");
    expect(data.severity).toBe("halt");
    expect(data.reasons.join(" ")).toContain("数据完整性");

    const halting = demotionDecision({ rollingSharpeRatio: 0.2 }, {}, "probation");
    expect(halting.to).toBe("retired");
    expect(halting.severity).toBe("halt");
  });

  it("has nothing to demote for draft or retired strategies", () => {
    expect(demotionDecision({ dataIntegrity: false }, {}, "draft").ok).toBe(false);
    expect(demotionDecision({ dataIntegrity: false }, {}, "retired").ok).toBe(false);
  });
});

describe("retirementReason", () => {
  it("prioritises data integrity over everything downstream", () => {
    const decision = retirementReason({ dataIntegrity: false, logicValidated: false });
    expect(decision.reasonCode).toBe("data");
    expect(decision.confidence).toBe("high");
    expect(decision.evidence.length).toBeGreaterThan(0);
  });

  it("classifies a rejected logic and a cost-eaten edge", () => {
    const logic = retirementReason({ logicValidated: false });
    expect(logic.reasonCode).toBe("logic");
    expect(logic.confidence).toBe("high");

    const cost = retirementReason({ grossReturn: 0.05, netReturn: -0.01 });
    expect(cost.reasonCode).toBe("cost");
    expect(cost.confidence).toBe("high");
    expect(cost.evidence.join(" ")).toContain("成本");
  });

  it("falls back to luck with low confidence when no falsifiable cause exists", () => {
    const luck = retirementReason({});
    expect(luck.reasonCode).toBe("luck");
    expect(luck.confidence).toBe("low");

    const noise = retirementReason({ liveTStat: 0.5 });
    expect(noise.reasonCode).toBe("luck");
    expect(noise.confidence).toBe("medium");
  });
});

describe("Graveyard", () => {
  const record: GraveyardRecord = {
    strategyId: "momentum-v2",
    reasonCode: "cost",
    evidence: "毛利 5% 被 60 bps 成本拖成 -1%",
    retiredAt: "2026-11-30T00:00:00.000Z",
  };

  it("registers a failure and refuses to duplicate the same reason", () => {
    const first = registerGraveyardRecord([], record);
    expect(first.ok).toBe(true);
    expect(first.records).toHaveLength(1);
    expect(graveyardKey(first.records[0]!)).toBe("momentum-v2::cost");

    const duplicate = registerGraveyardRecord(first.records, {
      ...record,
      evidence: "另一种说法",
    });
    expect(duplicate.ok).toBe(false);
    expect(duplicate.records).toHaveLength(1);
    expect(duplicate.duplicate?.evidence).toBe(record.evidence);
    expect(duplicate.message).toContain("已登记");
  });

  it("allows a different failure reason for the same strategy", () => {
    const first = registerGraveyardRecord([], record);
    const second = registerGraveyardRecord(first.records, {
      ...record,
      reasonCode: "data",
      evidence: "PIT 数据缺口",
    });

    expect(second.ok).toBe(true);
    expect(graveyardFor(second.records, "momentum-v2")).toHaveLength(2);
    expect(graveyardFor(second.records, "other")).toEqual([]);
  });

  it("rejects empty evidence and invalid timestamps", () => {
    expect(registerGraveyardRecord([], { ...record, evidence: "  " }).ok).toBe(false);
    expect(registerGraveyardRecord([], { ...record, strategyId: "" }).ok).toBe(false);
    expect(registerGraveyardRecord([], { ...record, retiredAt: "not-a-date" }).ok).toBe(false);
  });
});
