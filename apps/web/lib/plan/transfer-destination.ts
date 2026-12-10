import type { Network } from "@/config/networks";
import { lookupExchange } from "@/lib/exchange-registry";
import { addressErrorMessage, isValidGAddress } from "@/lib/utils/validation";
import type { Locale } from "@/lib/i18n/locale";
import { DESTINATION } from "@/lib/i18n/messages/app/destination";
import type { AssetDisposition } from "@/types/plan";

/** Why the address cannot receive a transfer, or null. A transfer outside the merge carries no
 *  deposit memo, so an exchange the registry lists could not credit it. */
export function depositAddressMessage(
  destination: string,
  network: Network,
  locale: Locale
): string | null {
  const exchange = lookupExchange(destination, network);
  if (!exchange) return null;
  return DESTINATION[locale].depositAddress(exchange.name);
}

export function transferDestinationError(
  destination: string,
  network: Network,
  locale: Locale
): string | null {
  return (
    addressErrorMessage(destination, locale) ?? depositAddressMessage(destination, network, locale)
  );
}

export function isUsableTransferDestination(
  destination: string | null | undefined,
  network: Network
): boolean {
  return (
    !!destination && isValidGAddress(destination) && lookupExchange(destination, network) === null
  );
}

/** The first asset whose chosen transfer destination the registry now lists, or null. */
export function refusedTransferAsset(
  dispositions: Record<string, AssetDisposition>,
  destinations: Record<string, string>,
  network: Network
): string | null {
  for (const [asset, disposition] of Object.entries(dispositions)) {
    const destination = destinations[asset];
    if (disposition === "transfer" && destination && lookupExchange(destination, network)) {
      return asset;
    }
  }
  return null;
}

export const TRANSFER_DESTINATION_REFUSED_NOTICE =
  "An account you chose to send an asset to is listed as an exchange deposit address, so the close stopped before its next step and nothing was submitted for it. A transfer in a close carries no deposit memo, so the exchange could not credit it. Choose a wallet you control for that asset below, then confirm again to continue.";

export class TransferDestinationRefusedError extends Error {
  constructor(readonly asset: string) {
    super(TRANSFER_DESTINATION_REFUSED_NOTICE);
    this.name = "TransferDestinationRefusedError";
  }
}
