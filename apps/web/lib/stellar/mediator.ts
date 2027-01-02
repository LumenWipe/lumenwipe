import type { Network } from "@/config/networks";
import {
  isStateChanged,
  readApiError,
  RELAY_BALANCE_CHANGED,
  UserFacingError,
} from "@/lib/utils/user-error";
import { appLocaleHeaders } from "@/lib/i18n/app-locale";

/**
 * Asks the backend to co-sign the shared-mediator forward payment leg of the
 * atomic exchange-merge transaction. The user has already signed their half
 * (the account merge); the backend validates the transaction shape and adds
 * the mediator's signature (see app/api/[network]/mediator/sign). It cannot
 * change the destination or amount, so it can never divert funds.
 *
 * @returns the fully-signed transaction XDR, ready to submit.
 */
export async function requestMediatorCosignature(
  userSignedXdr: string,
  network: Network
): Promise<string> {
  const res = await fetch(`/api/${network}/mediator/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...appLocaleHeaders() },
    body: JSON.stringify({ transaction: userSignedXdr }),
  });
  if (!res.ok) {
    const refusal = await readApiError(res);
    throw isStateChanged(refusal)
      ? new UserFacingError(RELAY_BALANCE_CHANGED, refusal.requestId)
      : refusal;
  }
  const { transaction } = (await res.json()) as { transaction: string };
  return transaction;
}
