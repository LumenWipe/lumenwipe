import type { MediatorCheckResult } from "@lumenwipe/types";
import type { Notice } from "@/lib/i18n/notice";

export function missingRequiredMemoError(
  check: Pick<MediatorCheckResult, "requiresMemo">,
  memo: string
): Notice | null {
  if (!check.requiresMemo || memo.trim() !== "") return null;
  return { key: "destinationNeedsMemo" };
}
