import { message } from "./define";

const RETRY_EN = "Retry in a moment.";
const RETRY_ES = "Vuelve a intentarlo en un momento.";
const TRY_AGAIN_EN = "Try again in a moment.";

/** The plain-language message of every error a plan request can answer with. */
export const ERROR_MESSAGES = {
  "error.accountNotFound": message(
    ({ address }: { address: string }) => `Account ${address} does not exist on this network.`,
    ({ address }) => `La cuenta ${address} no existe en esta red.`
  ),
  "error.accountTooLarge": message(
    ({ max, path }: { max: number; path: string }) =>
      `This account has more than ${max} entries in ${path}, more ` +
      `than a close can enumerate in a single read. Building a plan from a partial list ` +
      `would leave the rest behind permanently, so it is refused.`,
    ({ max, path }) =>
      `Esta cuenta tiene más de ${max} entradas en ${path}, más de las que un cierre puede ` +
      "enumerar en una sola lectura. Armar un plan con una lista parcial dejaría el resto atrás " +
      "para siempre, así que se rechaza."
  ),
  "error.stateChanged": message(
    () =>
      "Your account changed while the close was being prepared. Nothing was submitted; the " +
      "plan will be refreshed.",
    () =>
      "Tu cuenta cambió mientras se preparaba el cierre. No se envió nada; el plan se va a " +
      "actualizar."
  ),
  "error.providerUnusable": message(
    ({ address, missing }: { address: string; missing: string }) =>
      `The configured account-state provider returned an unusable response for ${address}: ` +
      `missing or malformed ${missing}. Closing an account requires proving the ` +
      `enumeration is complete, which these fields carry.`,
    ({ address, missing }) =>
      `El proveedor de estado de cuentas configurado devolvió una respuesta inutilizable para ` +
      `${address}: faltan o vienen mal formados ${missing}. Cerrar una cuenta exige probar que ` +
      "la enumeración está completa, y eso es lo que llevan esos campos."
  ),
  "error.destinationRead": message(
    ({ address }: { address: string }) =>
      `The destination account ${address} could not be read. ${RETRY_EN}`,
    ({ address }) => `No se pudo leer la cuenta de destino ${address}. ${RETRY_ES}`
  ),
  "error.issuerRead": message(
    () => `The assets issued by this account could not be read. ${RETRY_EN}`,
    () => `No se pudieron leer los activos emitidos por esta cuenta. ${RETRY_ES}`
  ),
  "error.ledgerRead": message(
    () => `The current ledger could not be read. ${RETRY_EN}`,
    () => `No se pudo leer el ledger actual. ${RETRY_ES}`
  ),
  "error.planSuperseded": message(
    () => "A newer plan request for this account replaced this one. Use the newer plan.",
    () =>
      "Una solicitud de plan más reciente para esta cuenta reemplazó a esta. Usa el plan más reciente."
  ),
  "error.upstream.rate_limited": message(
    () => `The data provider is busy right now. ${TRY_AGAIN_EN}`,
    () => `El proveedor de datos está ocupado ahora mismo. ${RETRY_ES}`
  ),
  "error.upstream.timeout": message(
    () => `The data provider took too long to answer. ${TRY_AGAIN_EN}`,
    () => `El proveedor de datos tardó demasiado en responder. ${RETRY_ES}`
  ),
  "error.upstream.unavailable": message(
    () => `The data provider is unavailable right now. ${TRY_AGAIN_EN}`,
    () => `El proveedor de datos no está disponible ahora mismo. ${RETRY_ES}`
  ),
  "error.upstream.bad_response": message(
    () => "The data provider could not answer this request.",
    () => "El proveedor de datos no pudo responder a esta solicitud."
  ),
  "error.unsupportedAddress.contract": message(
    () =>
      "This is a contract address (C...). Closing and analysing contract accounts is not supported yet. Use a Stellar account address (G...).",
    () =>
      "Esta es una dirección de contrato (C...). Todavía no se pueden cerrar ni analizar cuentas de contrato. Usa una dirección de cuenta de Stellar (G...)."
  ),
  "error.unsupportedAddress.muxed_contract": message(
    () =>
      "This is a muxed contract address (W...). Closing and analysing contract accounts is not supported yet. A muxed contract address is only valid as the destination of a Stellar Asset Contract transfer. Use a Stellar account address (G...).",
    () =>
      "Esta es una dirección de contrato muxed (W...). Todavía no se pueden cerrar ni analizar cuentas de contrato. Una dirección de contrato muxed solo es válida como destino de una transferencia de un Stellar Asset Contract. Usa una dirección de cuenta de Stellar (G...)."
  ),
  "error.planFailed": message(
    () => "Failed to build the close plan.",
    () => "No se pudo armar el plan de cierre."
  ),
  "error.planFailedFor": message(
    ({ address }: { address: string }) => `Failed to build the close plan for ${address}.`,
    ({ address }) => `No se pudo armar el plan de cierre de ${address}.`
  ),
  "error.invalidSource": message(
    () => "A valid source account (G...) is required.",
    () => "Se necesita una cuenta de origen válida (G...)."
  ),
  "error.invalidDestination": message(
    () => "Destination must be a valid account (G...).",
    () => "El destino tiene que ser una cuenta válida (G...)."
  ),
  "error.invalidAddresses": message(
    () => "A non-empty array of source accounts (G...) is required.",
    () => "Se necesita una lista no vacía de cuentas de origen (G...)."
  ),
  "error.invalidAddress": message(
    () => "Every address must be a valid Stellar account (G...).",
    () => "Cada dirección tiene que ser una cuenta de Stellar válida (G...)."
  ),
  "error.tooManyAddresses": message(
    ({ max }: { max: number }) => `At most ${max} addresses are allowed per batch.`,
    ({ max }) => `Se permiten como máximo ${max} direcciones por lote.`
  ),
};
