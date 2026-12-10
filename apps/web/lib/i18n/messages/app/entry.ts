import type { Locale } from "@/lib/i18n/locale";

export type EntryFeature = "steps" | "custody" | "exchanges";

const en = {
  home: {
    badge: "Non-custodial · Client-side signing only",
    title: "Close your Stellar account",
    lede: "Recover all the XLM locked in reserves. Remove trustlines, cancel offers, and merge your account in a guided, step-by-step flow, signed entirely in your browser.",
    details: "Account details",
    irreversible: "Irreversible action.",
    irreversibleBody:
      "An Account Merge transfers the XLM balance to the destination and removes the source account from the Stellar ledger. Make sure you have a working destination address before proceeding.",
    features: {
      steps: { label: "Step-by-step", desc: "Guided execution" },
      custody: { label: "Non-custodial", desc: "Keys never leave your browser" },
      exchanges: { label: "Exchange-friendly", desc: "Relay account support" },
    } satisfies Record<EntryFeature, { label: string; desc: string }>,
    receiveAs: "Receive as",
    soon: "Soon",
    allowances: "Allowance inspector",
    allowancesBody: "Audit and revoke token approvals - no close required",
  },
  resume: {
    title: "A close you started is saved in this browser",
    account: "Account",
    destination: "Destination",
    showFull: "Show the full address",
    memo: (memo: string): string => `Memo: ${memo}`,
    network: "Network",
    started: "Started",
    progress: "Progress",
    explained:
      "Resuming reads the account again and goes through analyze and review again, so you confirm the destination before anything is signed.",
    resume: (progress: string): string => `Resume this close: ${progress}`,
    progressSteps: (confirmed: number, count: number): string =>
      `${confirmed} of ${count} ${count === 1 ? "step" : "steps"} confirmed`,
    progressTransactions: (confirmed: number): string =>
      `${confirmed} ${confirmed === 1 ? "transaction" : "transactions"} confirmed`,
    checkAgain: "Check again",
    discard: "Discard this record",
    discardTitle: "Discard this record?",
    discardBody:
      "This deletes only this browser's saved record of the close. Your account on the network is not touched, and you can still start a close for it again.",
    keep: "Keep the record",
    discardConfirm: "Discard",
    startDifferent: "Start a different close",
    unreadable:
      "This browser could not read its saved closes, so a close you started here may not be listed. Enter the account below: the analysis reads it from the network and says when recent transactions on it look like a close.",
  },
  form: {
    modes: { wallet: "Connect wallet", address: "Paste address" },
    account: "Account to close",
    modesLabel: "How to choose the account",
    placeholder: "G... (the account to merge)",
    explainer:
      "We'll analyze this account's state so you can review and decide what happens to each balance before choosing a destination.",
    networkFailed: "Failed to connect to the Stellar network. Please try again.",
    analyzing: "Analyzing account...",
    analyze: "Analyze account",
  },
  wallet: {
    noWalletConnect:
      "Mobile wallets, LOBSTR included, need WalletConnect, which is not set up on this deployment. Browser wallets still work.",
    signerKeys: "These keys can sign for this account:",
    signerKeysLabel: "Keys that can sign",
    switchWallet: "Disconnect and choose another wallet",
    checking: (key: string): string => `Checking your wallet (${key})…`,
    stale: (key: string): string =>
      `Your wallet session (${key}) could not be checked. Reconnect your wallet before signing.`,
    connecting: "Connecting…",
    reconnect: "Reconnect wallet",
    wrongNetwork:
      "Your wallet is on a different network than this page. Switch networks in your wallet, or disconnect and reconnect the right one.",
    connected: (key: string): string => `Connected: ${key}`,
    disconnect: "Disconnect",
    confirmNetwork: (network: string): string =>
      `Your wallet does not report which network it is on. I checked that it is set to ${network}.`,
    connect: "Connect wallet",
  },
  secretKey: {
    label: "Secret key",
    invalid: "Not a valid Stellar secret key (must start with S)",
    valid: "Valid secret key",
    helper:
      "Anyone who has this key controls the account. Your secret key never leaves your browser. It is held in memory only, never persisted, and cleared when you finish, leave, or click Forget key.",
    show: "Show secret key",
  },
};

export type EntryCopy = typeof en;

const es: EntryCopy = {
  home: {
    badge: "Sin custodia · Firmas solo en tu navegador",
    title: "Cierra tu cuenta de Stellar",
    lede: "Recupera todo el XLM bloqueado en reservas. Quita las trustlines (líneas de confianza con un emisor de activos), cancela las offers (órdenes abiertas en el libro de órdenes) y haz el merge (fusión que cierra la cuenta y envía su saldo) de tu cuenta en un flujo guiado paso a paso, firmado por completo en tu navegador.",
    details: "Datos de la cuenta",
    irreversible: "Acción irreversible.",
    irreversibleBody:
      "Un Account Merge transfiere el saldo de XLM al destino y elimina la cuenta de origen del ledger de Stellar. Asegúrate de tener una dirección de destino que funcione antes de continuar.",
    features: {
      steps: { label: "Paso a paso", desc: "Ejecución guiada" },
      custody: { label: "Sin custodia", desc: "Tus claves nunca salen de tu navegador" },
      exchanges: { label: "Compatible con exchanges", desc: "Con relay account" },
    },
    receiveAs: "Recibir en",
    soon: "Pronto",
    allowances: "Inspector de autorizaciones",
    allowancesBody: "Revisa y revoca las autorizaciones de tokens, sin cerrar la cuenta",
  },
  resume: {
    title: "Un cierre que empezaste está guardado en este navegador",
    account: "Cuenta",
    destination: "Destino",
    showFull: "Mostrar la dirección completa",
    memo: (memo) => `Memo: ${memo}`,
    network: "Red",
    started: "Empezó",
    progress: "Avance",
    explained:
      "Al continuar se vuelve a leer la cuenta y se pasa otra vez por el análisis y la revisión, así que confirmas el destino antes de que se firme nada.",
    resume: (progress) => `Continuar este cierre: ${progress}`,
    progressSteps: (confirmed, count) =>
      `${confirmed} de ${count} ${count === 1 ? "paso confirmado" : "pasos confirmados"}`,
    progressTransactions: (confirmed) =>
      `${confirmed} ${confirmed === 1 ? "transacción confirmada" : "transacciones confirmadas"}`,
    checkAgain: "Volver a comprobar",
    discard: "Descartar este registro",
    discardTitle: "¿Descartar este registro?",
    discardBody:
      "Esto borra solo el registro del cierre que guarda este navegador. Tu cuenta en la red no se toca, y puedes volver a empezar un cierre de ella cuando quieras.",
    keep: "Conservar el registro",
    discardConfirm: "Descartar",
    startDifferent: "Empezar otro cierre",
    unreadable:
      "Este navegador no pudo leer sus cierres guardados, así que puede que no aparezca un cierre que empezaste aquí. Escribe la cuenta abajo: el análisis la lee de la red y avisa cuando sus transacciones recientes parecen las de un cierre.",
  },
  form: {
    modes: { wallet: "Conectar billetera", address: "Pegar dirección" },
    account: "Cuenta a cerrar",
    modesLabel: "Cómo elegir la cuenta",
    placeholder: "G... (la cuenta a cerrar)",
    explainer:
      "Analizaremos el estado de esta cuenta para que revises y decidas qué pasa con cada saldo antes de elegir un destino.",
    networkFailed: "No se pudo conectar con la red de Stellar. Inténtalo de nuevo.",
    analyzing: "Analizando la cuenta...",
    analyze: "Analizar la cuenta",
  },
  wallet: {
    noWalletConnect:
      "Las billeteras móviles, incluida LOBSTR, necesitan WalletConnect, que no está configurado en este despliegue. Las billeteras del navegador siguen funcionando.",
    signerKeys: "Estas claves pueden firmar por esta cuenta:",
    signerKeysLabel: "Claves que pueden firmar",
    switchWallet: "Desconectar y elegir otra billetera",
    checking: (key) => `Comprobando tu billetera (${key})…`,
    stale: (key) =>
      `No se pudo comprobar la sesión de tu billetera (${key}). Vuelve a conectarla antes de firmar.`,
    connecting: "Conectando…",
    reconnect: "Volver a conectar la billetera",
    wrongNetwork:
      "Tu billetera está en una red distinta a la de esta página. Cambia de red en tu billetera, o desconéctala y conecta la correcta.",
    connected: (key) => `Conectada: ${key}`,
    disconnect: "Desconectar",
    confirmNetwork: (network) =>
      `Tu billetera no indica en qué red está. Comprobé que está configurada en ${network}.`,
    connect: "Conectar billetera",
  },
  secretKey: {
    label: "Clave secreta",
    invalid: "No es una clave secreta de Stellar válida (debe empezar con S)",
    valid: "Clave secreta válida",
    helper:
      "Quien tenga esta clave controla la cuenta. Tu clave secreta nunca sale de tu navegador. Se mantiene solo en memoria, nunca se guarda y se borra cuando terminas, sales o haces clic en Olvidar la clave.",
    show: "Mostrar la clave secreta",
  },
};

/** The account entry page and the controls that name the account: the address, the wallet and
 *  the secret key field. */
export const ENTRY: Record<Locale, EntryCopy> = { en, es };
