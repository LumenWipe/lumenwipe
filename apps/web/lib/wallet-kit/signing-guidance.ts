import {
  ALBEDO_ID,
  HANA_ID,
  LEDGER_ID,
  RABET_ID,
  VARIAL_ID,
  WALLET_CONNECT_ID,
  XBULL_ID,
} from "./wallet-ids";
import type { Locale } from "@/lib/i18n/locale";
import { EXECUTE, type PromptPlace } from "@/lib/i18n/messages/app/execute";

/** Where each offered wallet shows its prompt, keyed by the kit's own ids. */
const PLACES: ReadonlyMap<string, PromptPlace> = new Map([
  [WALLET_CONNECT_ID, "app"],
  [VARIAL_ID, "extension"],
  [RABET_ID, "extension"],
  [HANA_ID, "extension"],
  [XBULL_ID, "window"],
  [ALBEDO_ID, "window"],
  [LEDGER_ID, "device"],
]);

/** What to do in the wallet being asked to sign, by its kit id. */
export function signingGuidance(walletId: string | null, locale: Locale): string {
  const place = (walletId !== null && PLACES.get(walletId)) || "any";
  return EXECUTE[locale].preSign.guidance[place];
}
