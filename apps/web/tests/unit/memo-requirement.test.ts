import { describe, expect, test } from "bun:test";
import { missingRequiredMemoError } from "@/lib/plan/memo-requirement";
import { noticeText, type Notice } from "@/lib/i18n/notice";

/** A refusal as an English reader sees it. */
const worded = (notice: Notice | null): string | null =>
  notice === null ? null : noticeText(notice, "en");

describe("missingRequiredMemoError", () => {
  test("stops a destination that requires a memo when none was entered", () => {
    expect(worded(missingRequiredMemoError({ requiresMemo: true }, ""))).toContain("needs a memo");
    expect(worded(missingRequiredMemoError({ requiresMemo: true }, "   "))).toContain(
      "needs a memo"
    );
  });

  test("lets a destination through once a memo is entered or when none is required", () => {
    expect(worded(missingRequiredMemoError({ requiresMemo: true }, "4411"))).toBeNull();
    expect(worded(missingRequiredMemoError({ requiresMemo: false }, ""))).toBeNull();
  });
});
