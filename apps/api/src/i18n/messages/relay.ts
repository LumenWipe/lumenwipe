import { message } from "./define";

/** The plain-language message of every refusal of the relay co-signature and the fee sponsor. */
export const RELAY_MESSAGES = {
  "relay.accountToSponsor": message(
    () => "The account to sponsor",
    () => "la cuenta que se va a patrocinar"
  ),
  "relay.accountToMerge": message(
    () => "The account being closed",
    () => "la cuenta que se está cerrando"
  ),
  "relay.forwardPaused": message(
    () =>
      "Closing into an exchange is paused right now. Choose a wallet you control as the " +
      "destination, or try again later.",
    () =>
      "El cierre hacia un exchange está en pausa en este momento. Elige como destino una wallet " +
      "que controles, o vuelve a intentarlo más tarde."
  ),
  "relay.notConfigured": message(
    () => "Exchange (mediator) flow is not configured on this server.",
    () => "El flujo de exchange (relay account) no está configurado en este servidor."
  ),
  "relay.keyMismatch": message(
    () => "The exchange flow is temporarily unavailable.",
    () => "El flujo de exchange no está disponible por el momento."
  ),
  "relay.missingTransaction": message(
    () => "Missing transaction",
    () => "Falta la transacción"
  ),
  "relay.invalidTransactionXdr": message(
    () => "Invalid transaction XDR",
    () => "El XDR de la transacción no es válido"
  ),
  "relay.structureNotAllowed": message(
    () => "Transaction structure not allowed",
    () => "La estructura de la transacción no está permitida"
  ),
  "relay.mergedAccountNotFound": message(
    () => "Merged account not found",
    () => "No se encontró la cuenta del merge"
  ),
  "relay.forwardExceedsBalance": message(
    () => "Forward amount exceeds the merged balance",
    () => "El monto reenviado supera el saldo del merge"
  ),
  "relay.balanceChanged": message(
    () =>
      "The balance of this account changed after the transaction was prepared. Nothing was " +
      "submitted. Request a new one and sign it again.",
    () =>
      "El saldo de esta cuenta cambió después de que se preparó la transacción. No se envió nada. " +
      "Pide una nueva y vuelve a firmarla."
  ),
  "relay.mustExpire": message(
    ({ seconds }: { seconds: number }) => `The transaction must expire within ${seconds} seconds.`,
    ({ seconds }) => `La transacción debe vencer en ${seconds} segundos como máximo.`
  ),
  "relay.expired": message(
    () => "The transaction has expired. Request a new one and sign it again.",
    () => "La transacción venció. Pide una nueva y vuelve a firmarla."
  ),
  "relay.sponsorPaused": message(
    () => "Fee sponsorship is paused right now. Analyze the account again to see what it needs.",
    () =>
      "El patrocinio de comisiones está en pausa en este momento. Analiza la cuenta de nuevo " +
      "para ver qué necesita."
  ),
  "relay.sponsorNotConfigured": message(
    () => "Sponsored-fee closes are not configured on this server.",
    () => "Los cierres con comisión patrocinada no están configurados en este servidor."
  ),
  "relay.feeBumpNotSponsorable": message(
    () => "A fee-bump envelope cannot itself be sponsored",
    () => "Un sobre de fee bump no se puede patrocinar a su vez"
  ),
  "relay.innerFeeNotZero": message(
    () => "The transaction to sponsor must have its own fee set to zero.",
    () => "La transacción que se va a patrocinar debe tener su propia comisión en cero."
  ),
  "relay.operationNotCovered": message(
    () => "This transaction contains an operation the sponsored-fee flow does not cover.",
    () => "Esta transacción contiene una operación que el flujo de comisión patrocinada no cubre."
  ),
  "relay.operationsOtherAccount": message(
    () => "Every operation in a sponsored transaction must act for the same account.",
    () => "Todas las operaciones de una transacción patrocinada deben actuar para la misma cuenta."
  ),
  "relay.sponsorSourceUnusable": message(
    () =>
      "The account to sponsor does not exist, or this transaction is not its next one. Request a new transaction and sign it again.",
    () =>
      "La cuenta que se va a patrocinar no existe, o esta transacción no es la siguiente de esa " +
      "cuenta. Pide una transacción nueva y vuelve a firmarla."
  ),
  "relay.feeBumpExceedsCap": message(
    () => "The sponsored fee exceeds what this endpoint will cover",
    () => "La comisión patrocinada supera lo que este endpoint cubre"
  ),
  "relay.budgetExhausted": message(
    () =>
      "Sponsored fees for this request have reached today's limit. Try again tomorrow, or fund the account so it can pay its own fee.",
    () =>
      "Las comisiones patrocinadas para esta solicitud llegaron al límite de hoy. Vuelve a " +
      "intentarlo mañana, o fondea la cuenta para que pueda pagar su propia comisión."
  ),
  "relay.check.invalidAddress": message(
    () => "Invalid address",
    () => "La dirección no es válida"
  ),
  "relay.check.exchange": message(
    ({ name }: { name: string }) => `${name} does not support direct account merges.`,
    ({ name }) => `${name} no acepta el merge directo de una cuenta.`
  ),
  "relay.check.missing": message(
    () => "Destination account does not exist yet. Merging into it will create it.",
    () => "La cuenta de destino todavía no existe. Hacer el merge hacia ella la va a crear."
  ),
  "relay.check.memoRequired": message(
    () => "Destination account exists and states that payments to it need a memo.",
    () => "La cuenta de destino existe e indica que los pagos que recibe necesitan un memo."
  ),
  "relay.check.mergeable": message(
    () => "Destination account exists and supports account merges.",
    () => "La cuenta de destino existe y acepta account merges."
  ),
};
