import type { TxIntent } from "@lumenwipe/types";
import { english, localized, type Text } from "@/i18n/text";

/** The intent with its summary written in English and kept for the response's language. */
export function withSummary(intent: TxIntent, summary: Text): TxIntent {
  return localized({ ...intent, summary: english(summary) }, { summary });
}
