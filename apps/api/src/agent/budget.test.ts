import type { AgentMessage } from "@epoch/agent";
import { describe, expect, it } from "vitest";
import { HttpError } from "../lib/errors";
import {
  CHARS_PER_TOKEN,
  estimateMessageTokens,
  estimateTokens,
  TokenBudget,
  tokensUsedFromMessages,
} from "./budget";

function assistantWithUsage(totalTokens: number): AgentMessage {
  return {
    id: `assistant-${totalTokens}`,
    role: "assistant",
    content: [{ type: "text", text: "done" }],
    provider: "test",
    model: "test-model",
    usage: { input: totalTokens, output: 0, totalTokens },
    stopReason: "stop",
    timestamp: 0,
  };
}

describe("TokenBudget", () => {
  it("treats limit 0 as unlimited", () => {
    const budget = new TokenBudget();
    expect(budget.unlimited).toBe(true);
    expect(budget.remaining).toBe(Number.POSITIVE_INFINITY);

    budget.charge(10_000);
    expect(budget.used).toBe(10_000);
    expect(budget.remaining).toBe(Number.POSITIVE_INFINITY);
    expect(() => budget.assertAvailable()).not.toThrow();
    expect(budget.snapshot()).toEqual({
      limit: 0,
      used: 10_000,
      remaining: null,
      estimated: false,
    });
  });

  it("charges tokens and reports the remaining balance", () => {
    const budget = new TokenBudget(100, 40);
    expect(budget.used).toBe(40);
    expect(budget.remaining).toBe(60);

    budget.charge(25);
    expect(budget.used).toBe(65);
    expect(budget.remaining).toBe(35);
  });

  it("throws a typed 429 BUDGET_EXCEEDED once the budget is spent", () => {
    const budget = new TokenBudget(100, 100);
    expect(budget.remaining).toBe(0);

    let thrown: unknown;
    try {
      budget.assertAvailable();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(HttpError);
    const error = thrown as HttpError;
    expect(error.status).toBe(429);
    expect(error.code).toBe("BUDGET_EXCEEDED");
    expect(error.message).toContain("100 of 100");
    expect(error.details).toEqual({ limit: 100, used: 100, remaining: 0, requested: 1 });
  });

  it("allows the last affordable turn and rejects the next one", () => {
    const budget = new TokenBudget(10, 9);
    expect(() => budget.assertAvailable()).not.toThrow();

    budget.charge(1);
    expect(budget.remaining).toBe(0);
    expect(() => budget.assertAvailable()).toThrow(HttpError);
  });

  it("ignores non-positive and non-finite charges", () => {
    const budget = new TokenBudget(10);
    budget.charge(0);
    budget.charge(-5);
    budget.charge(Number.NaN);
    budget.charge(Number.POSITIVE_INFINITY);
    expect(budget.used).toBe(0);
  });

  it("marks the budget estimated only for estimated charges", () => {
    const budget = new TokenBudget(100);
    budget.charge(10);
    expect(budget.estimated).toBe(false);

    budget.charge(5, { estimated: true });
    expect(budget.estimated).toBe(true);
    expect(budget.snapshot().estimated).toBe(true);

    // A later real charge does not un-set the estimate marker: `used` still
    // contains estimated tokens, so the UI must keep qualifying the number.
    budget.charge(5);
    expect(budget.estimated).toBe(true);
  });
});

describe("token estimation", () => {
  it("estimates characters / CHARS_PER_TOKEN, rounding up", () => {
    expect(CHARS_PER_TOKEN).toBe(4);
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2);
  });

  it("estimates a transcript from every message kind", () => {
    const messages: AgentMessage[] = [
      { id: "s", role: "system", content: "12345678", timestamp: 0 },
      { id: "u", role: "user", content: "12345678", timestamp: 0 },
      {
        id: "a",
        role: "assistant",
        content: [
          { type: "text", text: "1234" },
          { type: "thinking", text: "1234" },
          { type: "toolCall", id: "c", name: "get", arguments: { symbol: "AAPL" } },
        ],
        provider: "test",
        model: "test-model",
        usage: { input: 0, output: 0, totalTokens: 0 },
        stopReason: "toolUse",
        timestamp: 0,
      },
      {
        id: "t",
        role: "toolResult",
        toolCallId: "c",
        toolName: "get",
        content: "1234",
        isError: false,
        timestamp: 0,
      },
    ];

    expect(estimateMessageTokens(messages)).toBeGreaterThan(4);
    expect(estimateMessageTokens([])).toBe(0);
  });

  it("reconstructs spent tokens from persisted assistant usage", () => {
    const messages: AgentMessage[] = [
      { id: "u", role: "user", content: "go", timestamp: 0 },
      assistantWithUsage(12),
      assistantWithUsage(8),
      {
        id: "a0",
        role: "assistant",
        content: [],
        provider: "test",
        model: "m",
        usage: { input: 0, output: 0, totalTokens: 0 },
        stopReason: "aborted",
        timestamp: 0,
      },
    ];
    expect(tokensUsedFromMessages(messages)).toBe(20);
  });
});
