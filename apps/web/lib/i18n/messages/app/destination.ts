import type { Locale } from "@/lib/i18n/locale";

/** Why a memo cannot be sent as it was typed. */
export type MemoProblem =
  | { kind: "hash" }
  | { kind: "id-digits" }
  | { kind: "id-leading-zero" }
  | { kind: "id-too-large" }
  | { kind: "text-too-long"; bytes: number; max: number }
  | { kind: "required" };

const en = {
  address: "Destination address",
  placeholder: "G... (where to send your XLM)",
  helper:
    "All XLM from the merged account will be transferred here. This can be an exchange address.",
  memoType: "Memo type",
  memoTypeServed: (exchange: string): string =>
    `Check the memo type on ${exchange}'s deposit page and choose it here. A memo of the wrong type can leave the funds uncredited.`,
  memoTypeUnlisted:
    "Use the type the receiving wallet shows. A numeric id sent as text is not the same memo.",
  memoTypes: { text: "Text", id: "ID (numbers only)" },
  typeMismatch: (exchange: string, listed: "id" | "text", chosen: "id" | "text"): string =>
    `${exchange}'s deposit rules list a ${listed === "id" ? "numeric" : "text"} memo, not the ${chosen === "id" ? "numeric" : "text"} memo you chose. A memo of the wrong type can leave the funds uncredited, so this close cannot go ahead. Check the memo type on the exchange's deposit page. If you are sure of your choice, choose another destination.`,
  memo: "Payment memo",
  optional: "(optional)",
  bytes: (used: number, max: number): string => `${used} / ${max} bytes`,
  requiresMemo: (exchange: string): string => `${exchange} requires a memo for all deposits.`,
  requiresTypedMemo: (exchange: string, type: "id" | "text" | "hash"): string =>
    `${exchange} requires a ${type === "id" ? "numeric" : "text"} memo for all deposits.`,
  rulesVerified: (date: string, offline: boolean): string =>
    `Deposit rules last verified ${date}${offline ? " (offline copy)" : ""}.`,
  memoOptional: "Required by most exchanges to credit your deposit. Leave empty if not needed.",
  rulesExpired: (date: string): string =>
    `These deposit rules expired on ${date} and have not been re-checked. Closing into an exchange on unverified rules can send the funds somewhere nobody can credit them, so this is blocked until they are refreshed.`,
  memoDisputed: (exchange: string): string =>
    `We could not confirm which kind of memo ${exchange} expects: our two copies of its deposit rules disagree. A memo of the wrong kind can leave the funds uncredited, so closing into this exchange is blocked for now. Try again later, or choose another destination.`,
  memoPlaceholderId: "Enter numeric ID",
  memoPlaceholderText: "Enter memo text (max 28 bytes)",
  unrecognized: "We don't recognize this address as an exchange deposit address.",
  unrecognizedBody:
    "That doesn't mean it isn't one. Closing directly into an exchange or custodial account loses the funds: exchanges credit deposits from payments carrying a memo, and cannot credit a closed account. LumenWipe sends to the exchanges it recognizes through a shared relay account, but it cannot do that for an address it does not know. If this one belongs to an exchange, close to a personal wallet you control and send it from there, including the exchange's deposit memo.",
  acknowledge: "This is a wallet I control, not an exchange or custodial account.",
  sameAddress: "Source and destination are the same address.",
  memoProblem: (problem: MemoProblem): string => {
    switch (problem.kind) {
      case "hash":
        return "This exchange asks for a hash memo, which LumenWipe cannot send. Close to a personal wallet you control and send it from there.";
      case "id-digits":
        return "An id memo is digits only.";
      case "id-leading-zero":
        return "An id memo cannot start with 0.";
      case "id-too-large":
        return "An id memo is at most 18446744073709551615.";
      case "text-too-long":
        return `This memo is ${problem.bytes} bytes. A text memo holds at most ${problem.max}.`;
      case "required":
        return "This exchange needs a memo.";
    }
  },
  depositAddress: (exchange: string): string =>
    `This is a ${exchange} deposit address. A transfer in a close carries no deposit memo, so ${exchange} could not credit it. Send it to a wallet you control.`,
  rulesUnconfirmed:
    "The rules for this destination could not be confirmed. Refresh the page and try again. If it keeps happening, close to a personal Stellar wallet you control and send to the exchange from there.",
  relayUnavailable:
    "Sending your balance straight to this exchange isn't available right now. Instead, merge to a personal Stellar wallet you control, then send it to the exchange from there - remember to include the exchange's deposit memo, or it won't be credited.",
  accountNeedsMemo:
    "This account says every payment to it needs a memo. Add the memo it gave you, such as an exchange deposit memo, before continuing.",
};

export type DestinationCopy = typeof en;

const es: DestinationCopy = {
  address: "Dirección de destino",
  placeholder: "G... (a dónde enviar tu XLM)",
  helper:
    "Todo el XLM de la cuenta que cierras se transferirá aquí. Puede ser la dirección de un exchange.",
  memoType: "Tipo de memo",
  memoTypeServed: (exchange) =>
    `Revisa el tipo de memo en la página de depósito de ${exchange} y elígelo aquí. Un memo del tipo equivocado puede dejar los fondos sin acreditar.`,
  memoTypeUnlisted:
    "Usa el tipo que muestra la billetera que recibe. Un id numérico enviado como texto no es el mismo memo.",
  memoTypes: { text: "Texto", id: "ID (solo números)" },
  typeMismatch: (exchange, listed, chosen) =>
    `Las reglas de depósito de ${exchange} indican un memo ${listed === "id" ? "numérico" : "de texto"}, no el memo ${chosen === "id" ? "numérico" : "de texto"} que elegiste. Un memo del tipo equivocado puede dejar los fondos sin acreditar, así que este cierre no puede continuar. Revisa el tipo de memo en la página de depósito del exchange. Si estás seguro de tu elección, elige otro destino.`,
  memo: "Memo del pago",
  optional: "(opcional)",
  bytes: (used, max) => `${used} de ${max} bytes`,
  requiresMemo: (exchange) => `${exchange} exige un memo en todos los depósitos.`,
  requiresTypedMemo: (exchange, type) =>
    `${exchange} exige un memo ${type === "id" ? "numérico" : "de texto"} en todos los depósitos.`,
  rulesVerified: (date, offline) =>
    `Reglas de depósito verificadas por última vez el ${date}${offline ? " (copia sin conexión)" : ""}.`,
  memoOptional:
    "La mayoría de los exchanges lo exige para acreditar tu depósito. Déjalo vacío si no hace falta.",
  rulesExpired: (date) =>
    `Estas reglas de depósito vencieron el ${date} y no se han vuelto a comprobar. Cerrar hacia un exchange con reglas sin verificar puede enviar los fondos a un lugar donde nadie los puede acreditar, así que esto queda bloqueado hasta que se actualicen.`,
  memoDisputed: (exchange) =>
    `No pudimos confirmar qué tipo de memo espera ${exchange}: nuestras dos copias de sus reglas de depósito no coinciden. Un memo del tipo equivocado puede dejar los fondos sin acreditar, así que cerrar hacia este exchange queda bloqueado por ahora. Inténtalo más tarde o elige otro destino.`,
  memoPlaceholderId: "Ingresa el ID numérico",
  memoPlaceholderText: "Ingresa el texto del memo (máximo 28 bytes)",
  unrecognized: "No reconocemos esta dirección como una dirección de depósito de un exchange.",
  unrecognizedBody:
    "Eso no significa que no lo sea. Cerrar directo hacia un exchange o una cuenta custodiada hace que se pierdan los fondos: los exchanges acreditan los depósitos de pagos que llevan un memo, y no pueden acreditar el saldo de una cuenta que se cerró. LumenWipe envía a los exchanges que reconoce a través de una relay account (cuenta intermedia que reenvía el saldo) compartida, pero no puede hacerlo con una dirección que no conoce. Si esta pertenece a un exchange, cierra hacia una billetera personal que controles y envía desde ahí, con el memo de depósito del exchange.",
  acknowledge: "Es una billetera que controlo, no un exchange ni una cuenta custodiada.",
  sameAddress: "El origen y el destino son la misma dirección.",
  memoProblem: (problem) => {
    switch (problem.kind) {
      case "hash":
        return "Este exchange pide un memo de tipo hash, que LumenWipe no puede enviar. Cierra hacia una billetera personal que controles y envía desde ahí.";
      case "id-digits":
        return "Un memo de tipo id lleva solo dígitos.";
      case "id-leading-zero":
        return "Un memo de tipo id no puede empezar con 0.";
      case "id-too-large":
        return "Un memo de tipo id es como máximo 18446744073709551615.";
      case "text-too-long":
        return `Este memo ocupa ${problem.bytes} bytes. Un memo de texto admite como máximo ${problem.max}.`;
      case "required":
        return "Este exchange necesita un memo.";
    }
  },
  depositAddress: (exchange) =>
    `Esta es una dirección de depósito de ${exchange}. Una transferencia dentro de un cierre no lleva memo de depósito, así que ${exchange} no podría acreditarla. Envíala a una billetera que controles.`,
  rulesUnconfirmed:
    "No se pudieron confirmar las reglas de este destino. Actualiza la página e inténtalo de nuevo. Si sigue pasando, cierra hacia una billetera personal de Stellar que controles y envía al exchange desde ahí.",
  relayUnavailable:
    "Enviar tu saldo directo a este exchange no está disponible ahora. En su lugar, haz el merge hacia una billetera personal de Stellar que controles y luego envía al exchange desde ahí. Recuerda incluir el memo de depósito del exchange, o no se acreditará.",
  accountNeedsMemo:
    "Esta cuenta indica que cada pago que recibe necesita un memo. Agrega el memo que te dio, como el memo de depósito de un exchange, antes de continuar.",
};

/** The destination of the close and its memo, and why a destination cannot be used. */
export const DESTINATION: Record<Locale, DestinationCopy> = { en, es };
