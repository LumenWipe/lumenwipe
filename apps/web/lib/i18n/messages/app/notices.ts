import type { Locale } from "@/lib/i18n/locale";
import { ERRORS, type ErrorCopy } from "@/lib/i18n/messages/app/errors";

const en = {
  missingInputs: "Missing account or destination.",
  signerRemoved:
    "An earlier step of this close removed this key from the account's signers. Connect one of the signers it still has and try again.",
  signerUnknown:
    "The signer you're using isn't one of this account's known signers. Reconnect the correct wallet or secret key and try again.",
  weightNeeded: ({ weight }: { weight: number }): string =>
    `This account needs ${weight} more signing weight. Connect another signer to continue.`,
  planChanged:
    "Your account changed while the close was being prepared, so nothing was submitted for that step. The plan below has been refreshed from your account as it is now: review it and confirm again to continue.",
  transferDestinationRefused:
    "An account you chose to send an asset to is listed as an exchange deposit address, so the close stopped before its next step and nothing was submitted for it. A transfer in a close carries no deposit memo, so the exchange could not credit it. Choose a wallet you control for that asset below, then confirm again to continue.",
  noPausedStep: "There is no paused step to add these signatures to.",
  stepRunning: "Wait for the current step to finish, then add the response again.",
  responseUnreadable: "This response could not be read. Ask the cosigner to send it again.",
  fileUnreadable: "This file could not be read.",
  preAuthUnreadable: "This transaction could not be read. Check that you pasted the whole XDR.",
  preimageNotApplied: "Could not apply this preimage.",
};

type CloseNoticeCopy = typeof en;

const es: CloseNoticeCopy = {
  missingInputs: "Falta la cuenta o el destino.",
  signerRemoved:
    "Un paso anterior de este cierre quitó esta clave de los signers (firmantes adicionales de la cuenta). Conecta uno de los signers que todavía tiene y vuelve a intentarlo.",
  signerUnknown:
    "El signer (firmante adicional de la cuenta) que estás usando no es uno de los signers conocidos de esta cuenta. Vuelve a conectar la billetera o la clave secreta correcta y vuelve a intentarlo.",
  weightNeeded: ({ weight }) =>
    `A esta cuenta le falta un peso de firma de ${weight}. Conecta otro signer (firmante adicional de la cuenta) para continuar.`,
  planChanged:
    "Tu cuenta cambió mientras se preparaba el cierre, así que no se envió nada para ese paso. El plan de abajo se actualizó a partir de tu cuenta tal como está ahora: revísalo y vuelve a confirmar para continuar.",
  transferDestinationRefused:
    "Una cuenta a la que elegiste enviar un activo figura como dirección de depósito de un exchange, así que el cierre se detuvo antes de su siguiente paso y no se envió nada para él. Una transferencia dentro de un cierre no lleva memo de depósito, así que el exchange no podría acreditarla. Elige abajo una billetera que controles para ese activo y vuelve a confirmar para continuar.",
  noPausedStep: "No hay ningún paso en pausa al que agregar estas firmas.",
  stepRunning: "Espera a que termine el paso en curso y vuelve a agregar la respuesta.",
  responseUnreadable: "No se pudo leer esta respuesta. Pídele a quien firma que la envíe de nuevo.",
  fileUnreadable: "No se pudo leer este archivo.",
  preAuthUnreadable: "No se pudo leer esta transacción. Comprueba que pegaste el XDR completo.",
  preimageNotApplied: "No se pudo aplicar esta preimagen.",
};

export type NoticeCopy = CloseNoticeCopy & ErrorCopy;

/** The modules whose keys make up the notices. No key may be in two of them. */
export const NOTICE_MODULES: Record<string, Record<Locale, object>> = {
  notices: { en, es },
  errors: ERRORS,
};

/** The notices the close keeps until they are shown, worded in the reader's language then. */
export const NOTICES: Record<Locale, NoticeCopy> = {
  en: { ...en, ...ERRORS.en },
  es: { ...es, ...ERRORS.es },
};
