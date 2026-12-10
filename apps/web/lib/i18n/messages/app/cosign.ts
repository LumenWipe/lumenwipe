import type { Locale } from "@/lib/i18n/locale";

const en = {
  home: "LumenWipe",
  title: "Cosign a transaction",
  intro:
    "Sign one step of a close that someone else started, from this device. This page checks the request itself, signs it with your key, and gives you a response to send back. It sends nothing to the network and keeps nothing.",
  account: {
    heading: "1. Account",
    network: "Network",
    field: "Account to cosign for",
    helper: "Type the account address yourself. The request must be for this account.",
    reading: "Reading the account…",
  },
  request: {
    heading: "2. Request",
    file: "Request file",
    paste: "Or paste the request",
    pasteHelper: "Paste the text the initiator sent you.",
    check: "Check request",
  },
  summary: {
    heading: "3. What you are signing",
    removed: "Signers removed",
    none: "None",
    thresholds: "New thresholds",
    thresholdValues: (low: number, medium: number, high: number): string =>
      `Low ${low}, medium ${medium}, high ${high}`,
    fee: "Network fee",
    feeValue: (xlm: string): string => `${xlm} XLM`,
    timeLeft: "Time left",
    seconds: (seconds: number): string => `${seconds} seconds`,
    expired: "This request has expired",
    soleLead: "Signing this gives the master key,",
    soleTail:
      ", sole control of this account. After it, the master key holder alone decides where the funds go.",
    fingerprint: "Transaction hash characters",
    fingerprintHelper: "Type the 16 characters the initiator reads to you.",
    fingerprintMismatch: "The characters do not match. Do not sign. Check them with the initiator.",
  },
  sign: {
    heading: "4. Sign",
    howToSign: "How to sign",
    wallet: "Wallet",
    secretKey: "Secret key",
    keyAnyway: "Use a secret key anyway",
    keyWarning:
      "This page runs on a shared website. A wallet keeps your key out of the page; a secret key typed here is held by this page until you sign or leave. Use a wallet if you can.",
    keyLoaded: "Secret key loaded for",
    sign: "Sign this transaction",
  },
  response: {
    heading: "5. Send the response back",
    body: "Save or copy the response and send it to the initiator. It holds only your signature. Anyone who holds enough signatures can submit this transaction until it expires.",
    save: "Save response file",
    copy: "Copy response",
    copied: "Response copied.",
    copyFailed: "Could not copy. Save the file instead.",
    done: "Done: forget this request",
  },
};

export type CosignCopy = typeof en;

const es: CosignCopy = {
  home: "LumenWipe",
  title: "Cofirmar una transacción",
  intro:
    "Firma, desde este dispositivo, un paso de un cierre que empezó otra persona. Esta página revisa la solicitud por sí misma, la firma con tu clave y te da una respuesta para devolver. No envía nada a la red y no guarda nada.",
  account: {
    heading: "1. Cuenta",
    network: "Red",
    field: "Cuenta para la que cofirmas",
    helper: "Escribe tú mismo la dirección de la cuenta. La solicitud debe ser para esta cuenta.",
    reading: "Leyendo la cuenta…",
  },
  request: {
    heading: "2. Solicitud",
    file: "Archivo de solicitud",
    paste: "O pega la solicitud",
    pasteHelper: "Pega el texto que te envió quien inició el cierre.",
    check: "Revisar la solicitud",
  },
  summary: {
    heading: "3. Qué vas a firmar",
    removed: "Signers (firmantes adicionales de la cuenta) que se quitan",
    none: "Ninguno",
    thresholds: "Umbrales nuevos",
    thresholdValues: (low, medium, high) => `Bajo ${low}, medio ${medium}, alto ${high}`,
    fee: "Comisión de red",
    feeValue: (xlm) => `${xlm} XLM`,
    timeLeft: "Tiempo restante",
    seconds: (seconds) => `${seconds} segundos`,
    expired: "Esta solicitud venció",
    soleLead: "Firmar esto le da a la clave maestra,",
    soleTail:
      ", el control exclusivo de esta cuenta. Después, solo quien tiene la clave maestra decide a dónde van los fondos.",
    fingerprint: "Caracteres del hash de la transacción",
    fingerprintHelper: "Escribe los 16 caracteres que te lee quien inició el cierre.",
    fingerprintMismatch:
      "Los caracteres no coinciden. No firmes. Compruébalos con quien inició el cierre.",
  },
  sign: {
    heading: "4. Firmar",
    howToSign: "Cómo firmar",
    wallet: "Billetera",
    secretKey: "Clave secreta",
    keyAnyway: "Usar una clave secreta de todos modos",
    keyWarning:
      "Esta página corre en un sitio web compartido. Una billetera mantiene tu clave fuera de la página; una clave secreta escrita aquí queda en esta página hasta que firmes o salgas. Usa una billetera si puedes.",
    keyLoaded: "Clave secreta cargada para",
    sign: "Firmar esta transacción",
  },
  response: {
    heading: "5. Devuelve la respuesta",
    body: "Guarda o copia la respuesta y envíala a quien inició el cierre. Solo contiene tu firma. Cualquiera que tenga suficientes firmas puede enviar esta transacción hasta que venza.",
    save: "Guardar el archivo de respuesta",
    copy: "Copiar la respuesta",
    copied: "Respuesta copiada.",
    copyFailed: "No se pudo copiar. Guarda el archivo en su lugar.",
    done: "Listo: olvidar esta solicitud",
  },
};

/** The copy of the co-sign station. */
export const COSIGN: Record<Locale, CosignCopy> = { en, es };
