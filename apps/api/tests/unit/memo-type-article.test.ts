/**
 * A listed exchange that needs one memo type refuses any other (memo-rules.ts envelopeMemoProblem).
 * The refusal names the type with the right English article, and its Spanish counterpart stays
 * the "memo de tipo" form, which takes no article.
 */
import { describe, expect, test } from "bun:test";
import { Memo } from "@stellar/stellar-sdk";
import { envelopeMemoProblem, type MemoRule } from "@/lib/close-api/memo-rules";
import { localize } from "@/i18n/localize";

const rule = (memoType: MemoRule["memoType"]): MemoRule => ({
  required: true,
  memoType,
  fixedType: true,
  source: "registry",
});

describe("a memo of the wrong type is refused with the type named correctly", () => {
  test("an id memo, in English and Spanish", () => {
    const problem = envelopeMemoProblem(Memo.text("4411"), rule("id"));
    expect(problem?.message).toBe("This destination requires an id memo.");
    expect(localize(problem, "es")?.message).toBe("Este destino requiere un memo de tipo id.");
  });

  test("a text memo keeps its article, in English and Spanish", () => {
    const problem = envelopeMemoProblem(Memo.id("4411"), rule("text"));
    expect(problem?.message).toBe("This destination requires a text memo.");
    expect(localize(problem, "es")?.message).toBe("Este destino requiere un memo de tipo text.");
  });
});
