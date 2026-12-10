import type { Network } from "@/config/networks";
import type { Locale } from "@/lib/i18n/locale";

export type RiskFeature =
  "merge" | "trustlines" | "conversion" | "offers" | "data" | "signers" | "claims";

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
    stale: "Stats · stale",
    live: "Live stats",
    testnetClosed: "Testnet closed",
    mainnetClosed: "Mainnet closed",
    recoveredOnMainnet: "Recovered on mainnet",
    testnet: "testnet",
    mainnet: "mainnet",
    recoveredShort: "recovered on mainnet",
  },
  risk: {
    title: "Beta Software - Use at Your Own Risk",
    subtitle: "LumenWipe is under active development",
    lead: "Closing a Stellar account is",
    permanent: "permanent and irreversible",
    rest: " - always verify your destination address before signing. Bugs may still exist; use at your own risk.",
    confirmed: "Confirmed working",
    features: {
      merge: "Account merge (direct and via exchange relay account)",
      trustlines: "Trustline removal",
      conversion: "Asset-to-XLM conversion via DEX path payments",
      offers: "DEX offer cancellation",
      data: "Data entry removal",
      signers: "Signer normalization and multisig cleanup",
      claims: "Claimable balance claiming",
    } satisfies Record<RiskFeature, string>,
    defi: "Soroban DeFi positions: Blend pool positions (supply, collateral, debt) leave with the close, BLND emissions claimed first; so do Aquarius liquidity pools, with their AQUA rewards, Soroswap liquidity pools, and Phoenix liquidity pools, with staked shares unbonded first. FxDAO vaults close on testnet, with the debt repaid and the XLM collateral returned; on mainnet FxDAO's vaults no longer take repayments, so a vault there blocks the close. Blend backstop deposits only leave once their withdrawal cooldown has run out - Blend makes you queue and wait. Aquarius concentrated-liquidity positions are detected but not exited. Anything that cannot be exited blocks the close by name until you handle it yourself.",
    accept: "I understand, continue",
    oncePerSession: "This notice appears once per browser session.",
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
    stale: "Estadísticas · desactualizadas",
    live: "Estadísticas en vivo",
    testnetClosed: "Cerradas en testnet",
    mainnetClosed: "Cerradas en mainnet",
    recoveredOnMainnet: "Recuperado en mainnet",
    testnet: "testnet",
    mainnet: "mainnet",
    recoveredShort: "recuperados en mainnet",
  },
  risk: {
    title: "Software beta: úsalo bajo tu propio riesgo",
    subtitle: "LumenWipe está en desarrollo activo",
    lead: "Cerrar una cuenta de Stellar es",
    permanent: "permanente e irreversible",
    rest: ": verifica siempre tu dirección de destino antes de firmar. Todavía puede haber errores; úsalo bajo tu propio riesgo.",
    confirmed: "Funciona y está comprobado",
    features: {
      merge: "Merge de la cuenta (directo y a través de la relay account del exchange)",
      trustlines: "Eliminación de trustlines",
      conversion: "Conversión de activos a XLM con path payments del DEX",
      offers: "Cancelación de offers del DEX",
      data: "Eliminación de data entries",
      signers: "Normalización de signers y limpieza de multifirma",
      claims: "Reclamo de saldos reclamables",
    },
    defi: "Posiciones de DeFi en Soroban: las posiciones en pools de Blend (suministro, colateral, deuda) salen con el cierre, con las emisiones de BLND reclamadas primero; también los pools de liquidez de Aquarius, con sus recompensas en AQUA, los pools de liquidez de Soroswap y los pools de liquidez de Phoenix, con las participaciones en staking liberadas primero. Los vaults de FxDAO se cierran en testnet, con la deuda pagada y el colateral en XLM devuelto; en mainnet los vaults de FxDAO ya no aceptan pagos, así que un vault ahí bloquea el cierre. Los depósitos de backstop de Blend solo salen cuando termina su periodo de espera de retiro: Blend te hace pedir el retiro y esperar. Las posiciones de liquidez concentrada de Aquarius se detectan, pero no se cierran. Todo lo que no se puede cerrar bloquea el cierre, con su nombre, hasta que lo resuelvas tú.",
    accept: "Entiendo, continuar",
    oncePerSession: "Este aviso aparece una vez por sesión del navegador.",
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
