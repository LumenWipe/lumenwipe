import type { Network } from "@/config/networks";
import type { Locale } from "@/lib/i18n/locale";

const en = {
  nav: {
    home: "LumenWipe home",
    howItWorks: "How it works",
    blog: "Blog",
    history: "Close history",
    language: "Language",
  },
  networkDetail: {
    mainnet: "MAINNET: real funds",
    testnet: "TESTNET: no real value",
  } satisfies Record<Network, string>,
  stats: {
    staleHint: "Stats service unreachable - showing last known values",
    testnet: "testnet",
    mainnet: "mainnet",
    recoveredShort: "recovered on mainnet",
  },
  risk: {
    title: "LumenWipe is in beta",
    permanent: "Closing an account cannot be undone.",
    rest: "It may still have bugs. Before you sign, we show you each step and you check where your XLM goes.",
    whatWorks: "See what works today",
    works: [
      "Close the account and send its XLM to your wallet or an exchange",
      "Remove assets you no longer use, or convert them to XLM",
      "Cancel open orders, delete stored data and remove extra signers",
      "Claim balances waiting for you",
      "Exit most Blend, Soroswap, Phoenix and Aquarius positions",
    ],
    blockers:
      "If we find something that cannot be closed yet, we tell you what it is before you sign.",
    accept: "Got it",
  },
  error: {
    title: "Something went wrong",
    maySent:
      "An unexpected error occurred. Some transactions may already be confirmed. Check the account on the explorer before retrying. You can resume the close from the home page, which re-reads the account first.",
    nothingSent: "An unexpected error occurred. Nothing has been signed or sent.",
    reference: "ref:",
    copyReference: "Copy error reference",
    copied: "Copied",
    tryAgain: "Try again",
    resume: "Resume the close",
    viewAccount: "View the account",
    home: "Go home",
  },
};

export type ShellCopy = typeof en;

const es: ShellCopy = {
  nav: {
    home: "Inicio de LumenWipe",
    howItWorks: "Cómo funciona",
    blog: "Blog",
    history: "Historial de cierres",
    language: "Idioma",
  },
  networkDetail: {
    mainnet: "MAINNET: fondos reales",
    testnet: "TESTNET: sin valor real",
  },
  stats: {
    staleHint: "El servicio de estadísticas no responde; se muestran los últimos valores conocidos",
    testnet: "testnet",
    mainnet: "mainnet",
    recoveredShort: "recuperados en mainnet",
  },
  risk: {
    title: "LumenWipe está en beta",
    permanent: "Cerrar una cuenta no se puede deshacer.",
    rest: "Todavía puede tener errores. Antes de firmar te mostramos cada paso y revisas a dónde va tu XLM.",
    whatWorks: "Ver qué funciona hoy",
    works: [
      "Cerrar la cuenta y enviar su XLM a tu billetera o a un exchange",
      "Quitar los activos que ya no usas, o cambiarlos a XLM",
      "Cancelar órdenes abiertas, borrar datos guardados y quitar firmantes de más",
      "Reclamar saldos que te están esperando",
      "Salir de la mayoría de posiciones en Blend, Soroswap, Phoenix y Aquarius",
    ],
    blockers:
      "Si encontramos algo que todavía no se puede cerrar, te decimos qué es antes de que firmes.",
    accept: "Entendido",
  },
  error: {
    title: "Algo salió mal",
    maySent:
      "Ocurrió un error inesperado. Puede que ya estén confirmadas algunas transacciones. Revisa la cuenta en el explorador antes de reintentar. Puedes reanudar el cierre desde la página de inicio, que primero vuelve a leer la cuenta.",
    nothingSent: "Ocurrió un error inesperado. No se ha firmado ni enviado nada.",
    reference: "ref.:",
    copyReference: "Copiar la referencia del error",
    copied: "Copiada",
    tryAgain: "Intentar de nuevo",
    resume: "Reanudar el cierre",
    viewAccount: "Ver la cuenta",
    home: "Ir al inicio",
  },
};

/** The app's frame: the header, the network badge, the live stats, the risk notice and the route
 *  error page. */
export const SHELL: Record<Locale, ShellCopy> = { en, es };
