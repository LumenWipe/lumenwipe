import { message } from "./define";

type Amount = { amount: string; asset: string };

const plural = (n: number, one: string, other: string): string => (n === 1 ? one : other);

const CONFIRM_EN = "Converting needs your confirmation.";
const CONFIRM_ES = "Convertir necesita tu confirmación.";

/** What each option of a decision does, as its card says it. */
export const NOTE_MESSAGES = {
  "note.destinationWallet": message(
    () =>
      "This address is a wallet you control. Closing directly into an exchange or custodial " +
      "deposit address loses the funds: exchanges credit deposits from payments carrying a " +
      "memo, and cannot credit an account merge.",
    () =>
      "Esta dirección es una wallet que controlas. Cerrar directo hacia un exchange o una " +
      "dirección de depósito custodial hace perder los fondos: los exchanges acreditan los " +
      "depósitos de pagos que llevan memo, y no pueden acreditar un merge de cuenta."
  ),
  "note.defiChecked": message(
    () =>
      "I checked this account's trustlines myself (e.g. on an explorer) and confirmed " +
      "they are for other assets, not open DeFi positions in a protocol LumenWipe " +
      "recognizes.",
    () =>
      "Revisé por mi cuenta las trustlines de esta cuenta (por ejemplo, en un explorador) y " +
      "confirmé que son de otros activos, no posiciones de DeFi abiertas en un protocolo que " +
      "LumenWipe reconoce."
  ),
  "note.issuerSupply": message(
    () =>
      "I understand that merging this account leaves the holders of the assets it issued " +
      "unable to redeem them.",
    () =>
      "Entiendo que hacer el merge de esta cuenta deja a quienes tienen los activos que emitió " +
      "sin poder canjearlos."
  ),
  "note.leavePosition": message(
    ({
      count: n,
      label,
      contract,
      usdValue,
    }: {
      count: number;
      label: string;
      contract: string;
      usdValue: string | null;
    }) =>
      `I choose to close this account without withdrawing ` +
      `the ${n === 1 ? "" : `${n} `}${label} position${plural(n, "", "s")} in ${contract} ` +
      `(${usdValue === null ? "value unknown" : `about $${usdValue}`}). It stays tied to this ` +
      "address after the merge, and this close does not recover it.",
    ({ count: n, label, contract, usdValue }) =>
      `Elijo cerrar esta cuenta sin retirar ` +
      `${n === 1 ? `la posición de ${label}` : `las ${n} posiciones de ${label}`} en ${contract} ` +
      `(${usdValue === null ? "valor desconocido" : `unos $${usdValue}`}). ` +
      `${plural(n, "Queda ligada", "Quedan ligadas")} a esta dirección después del merge, y ` +
      `este cierre no ${plural(n, "la", "las")} recupera.`
  ),
  "note.convertHighImpact": message(
    () => `This swap delivers much less than the current market price suggests. ${CONFIRM_EN}`,
    () =>
      `Este swap entrega mucho menos de lo que sugiere el precio de mercado actual. ${CONFIRM_ES}`
  ),
  "note.convertDisagreement": message(
    () =>
      `The two swap providers' quotes differ by more than 10%, so this one may not hold. ${CONFIRM_EN}`,
    () =>
      `Las cotizaciones de los dos proveedores de swap difieren en más del 10%, así que esta puede no mantenerse. ${CONFIRM_ES}`
  ),
  "note.convertImpactUnknown": message(
    () => `The price impact of this swap could not be measured. ${CONFIRM_EN}`,
    () => `No se pudo medir el impacto en el precio de este swap. ${CONFIRM_ES}`
  ),
  "note.tokenTransfer": message(
    () => "Sends the balance, as this token, to an account you name. No trustline is needed.",
    () => "Envía el saldo, como este token, a la cuenta que indiques. No hace falta una trustline."
  ),
  "note.tokenLeave": message(
    () =>
      "Leaves the balance with this address. The account closes; the tokens stay bound to " +
      "the same key and can only be reached by funding this address again.",
    () =>
      "Deja el saldo en esta dirección. La cuenta se cierra; los tokens quedan ligados a la " +
      "misma clave y solo se pueden recuperar si vuelves a fondear esta dirección."
  ),
  "note.assetTransfer": message(
    () => "Sends the balance, as this asset, to an account that already holds its trustline.",
    () => "Envía el saldo, como este activo, a una cuenta que ya tiene su trustline."
  ),
  "note.returnToIssuer": message(
    () => "Sends the balance back to the issuer; you receive no XLM.",
    () => "Devuelve el saldo al emisor; no recibes XLM."
  ),
  "note.dust": message(
    () => "The balance is too small to swap; it is returned to the issuer.",
    () => "El saldo es demasiado pequeño para un swap; se devuelve al emisor."
  ),
  "note.noRoute": message(
    () => "No conversion route exists; the balance is returned to the issuer.",
    () => "No hay ruta de conversión; el saldo se devuelve al emisor."
  ),
  "note.forfeit": message(
    ({ amount, asset }: Amount) =>
      `Leaves ${amount} ${asset} unclaimed; permanently inaccessible once the account is merged.`,
    ({ amount, asset }) =>
      `Deja ${amount} ${asset} sin reclamar; queda inaccesible para siempre cuando se haga el merge de la cuenta.`
  ),
  "note.forfeitBecause": message(
    ({ reason, forfeit }: { reason: string; forfeit: string }) => `${reason} ${forfeit}`,
    ({ reason, forfeit }) => `${reason} ${forfeit}`
  ),
  "note.addTrustline": message(
    ({ asset }: { asset: string }) => `Adds a ${asset} trustline, then claims the balance.`,
    ({ asset }) => `Agrega una trustline de ${asset} y luego reclama el saldo.`
  ),
  "note.bulkForfeit": message(
    ({ count: n }: { count: number }) =>
      `Leaves all ${n} balances that cannot be claimed now unclaimed; they become permanently inaccessible once the account is merged. Balances you can claim now are not affected.`,
    ({ count: n }) =>
      `Deja sin reclamar los ${n} saldos que no se pueden reclamar ahora; quedan inaccesibles para siempre cuando se haga el merge de la cuenta. Los saldos que sí puedes reclamar ahora no cambian.`
  ),
};
