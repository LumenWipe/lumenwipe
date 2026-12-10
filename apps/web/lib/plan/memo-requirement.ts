import type { MediatorCheckResult } from "@lumenwipe/types";
import type { Locale } from "@/lib/i18n/locale";
import { DESTINATION } from "@/lib/i18n/messages/app/destination";

export function missingRequiredMemoError(
  check: Pick<MediatorCheckResult, "requiresMemo">,
  memo: string,
  locale: Locale
): string | null {
  if (!check.requiresMemo || memo.trim() !== "") return null;
  return DESTINATION[locale].accountNeedsMemo;
}
