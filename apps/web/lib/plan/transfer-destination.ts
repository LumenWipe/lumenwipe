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

export class TransferDestinationRefusedError extends Error {
  constructor(readonly asset: string) {
    super(`The transfer destination for ${asset} is an exchange deposit address.`);
    this.name = "TransferDestinationRefusedError";
  }
}
