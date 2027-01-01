import { plural, pluralForm } from "@/lib/i18n/format";
import type { Locale } from "@/lib/i18n/locale";

/** What the analyze page says it is doing, as its live region reads it. */
export type AnalyzeStatus = "updating" | "analyzed" | "updated";

const n = (count: number, one: string, other: string): string =>
  plural("en", count, { one, other });
const nEs = (count: number, one: string, other: string): string =>
  plural("es", count, { one, other });
const formEs = (count: number, one: string, other: string): string =>
  pluralForm("es", count, { one, other });

const en = {
  page: {
    status: {
      updating: "Updating plan",
      analyzed: "Account analyzed",
      updated: "Plan updated",
    } satisfies Record<AnalyzeStatus, string>,
    analyzing: "Analyzing account...",
    failed: "Analysis failed",
    tryAgain: "Try again",
    goBack: "Go back",
    backToEntry: "Back to account entry",
    heading: "Decide what happens to each item",
    staleTitle: "The plan below may not reflect your last answer",
    retry: "Retry",
    updatingPlan: "Updating the plan",
    readOnlyTitle: "This account can be viewed, but not closed right now",
    readOnly:
      "The service that lists claimable balances is not answering. What you see below was read from the Stellar network, but any claimable balances are missing from it, and a close could leave them behind. Try again in a few minutes.",
  },
  view: {
    building: "Building your plan",
    buildingButton: "Building your plan...",
    review: "Review the full plan",
    whatItDoes: "What this close will do",
    refresh: "Refresh the plan",
    destination: "Destination",
    destinationReady: "Every item is decided. Enter where the recovered XLM should go.",
    destinationEarly:
      "You can enter this now. The button below unlocks once every item above is decided.",
    jump: (left: number): string =>
      left === 1 ? "1 decision left, jump to it" : `${left} decisions left, jump to next`,
    reasonsLabel: "Before you can review",
    undo: {
      restored: (count: number): string =>
        `Restored the earlier answer for ${n(count, "balance", "balances")}.`,
      cleared: (count: number): string =>
        `${n(count, "balance", "balances")} need${count === 1 ? "s" : ""} a new answer: the plan no longer offers the earlier one.`,
      kept: (count: number): string =>
        `${n(count, "balance", "balances")} answered since then ${count === 1 ? "keeps its" : "keep their"} answer.`,
      nothing: "Nothing to undo.",
    },
  },
  reasons: {
    replanning: "The plan is being updated",
    stale: "The plan below may not reflect your last answer",
    claimsUnknown: "The account's claimable balances could not be read. Try again in a few minutes",
    blockers: (count: number): string =>
      count === 1 ? "Resolve the blocker above" : `Resolve the ${count} blockers above`,
    withheld: "The plan for this account's assets could not be loaded. Refresh to try again",
    open: (summary: string): string => `Open: ${summary}`,
    openKinds: {
      asset: (count: number): string => n(count, "asset", "assets"),
      claim: (count: number): string => n(count, "claimable balance", "claimable balances"),
      confirmation: (count: number): string => n(count, "confirmation", "confirmations"),
    },
    unquoted: (code: string): string =>
      `No swap quote is available for ${code}, so it cannot be swapped in this close. Choose another answer for it, or refresh the plan`,
    destinationEmpty: "Enter a destination",
    destinationInvalid: "Enter a valid Stellar address as the destination",
    destinationSelf: "The destination cannot be the account being closed",
    registryStale:
      "This exchange's deposit rules have expired, so it cannot be used as the destination",
    registryDisputed:
      "This exchange's memo rules could not be confirmed right now. Try again later or choose another destination",
    memoTypeUnchosen: "Choose the memo type this exchange asks for",
    memoTypeMismatch: "The memo type you chose does not match this exchange's deposit rules",
    memoMissing: "Memo is required by this exchange",
    memoInvalid: "The memo is not valid",
    acknowledge: "Confirm the destination is a wallet you control",
    destinationUnchosen: "Choose where to send it",
    unknownExchange: "We can't send straight to this exchange: send to your wallet",
    exchangeAsWallet: 'That address is an exchange\'s: choose "An exchange"',
    ready: "Ready to review the full plan",
    left: (count: number): string =>
      `${n(count, "thing", "things")} left before you can review the plan`,
  },
  chips: {
    needs: (count: number): string => `Needs your answer (${count})`,
    done: "Done",
    informational: "Informational",
  },
  summary: {
    title: "Account summary",
    receive: "You will receive about",
    at: "at",
    atLater: "at the destination you enter below",
    destinationAddress: "destination address",
  },
  estimate: {
    feesExceed:
      "The estimated network fees are more than this account's balance would cover, so nothing may arrive.",
    base: "An estimate, after network fees.",
    includesReserve: (xlm: string): string =>
      `Includes ${xlm} XLM that Stellar holds back in this account until it is closed.`,
    swaps: "It counts the least each chosen swap may deliver.",
    pools: "It counts the least XLM each pool withdrawal may return.",
    unquoted: (count: number): string =>
      count === 1
        ? "It leaves out one swap that has no estimate."
        : `It leaves out ${count} swaps that have no estimate.`,
    flagged: (count: number): string =>
      count === 1
        ? "One swap you confirmed was flagged on its card: it may deliver much less than the current market price suggests."
        : `${count} swaps you confirmed were flagged on their cards: they may deliver much less than the current market price suggests.`,
    uncomputedExits: (names: string): string => `It leaves out what exiting ${names} pays out.`,
    exitName: (protocol: string, contract: string): string =>
      `the ${protocol} position in ${contract}`,
    exitsJoin: (names: readonly string[]): string =>
      names.length === 1
        ? names[0]!
        : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`,
    defiExits: "It leaves out any XLM that exiting your DeFi positions pays out.",
    lines: {
      balance: "XLM balance",
      fees: "Network fees",
      swaps: "Swaps to XLM, at least",
      pools: "Pool withdrawals, at least",
      exits: "DeFi exits, at least",
      claims: "XLM claimed",
      reserves: "of which Stellar holds back until the close",
      total: "You will receive about",
    },
  },
  blockers: {
    blocking: "Cannot proceed - blockers found",
    verification: "Needs verification",
    learnMore: "Learn more",
    verified: "Verified on-chain",
    verifiedScope:
      "This check covers the DeFi protocols LumenWipe recognizes today. To look for anything else this account holds, review it on an explorer.",
    explorer: "Open in explorer",
  },
  busy: {
    stop: "Stop waiting",
  },
  defiAck: {
    titleSweep: "Confirm what the assets added to this account are for.",
    titleUnconfirmed: "DeFi position data for this account could not be confirmed.",
    found:
      "A direct on-chain check found the DeFi positions shown below, but it cannot rule out a position in a protocol LumenWipe does not recognize. Check the assets added to this account (its trustlines) yourself, for example on an explorer, before continuing.",
    none: "A direct on-chain check found no open DeFi positions in the protocols LumenWipe recognizes today, but it cannot rule out one it does not recognize. Check the assets added to this account (its trustlines) yourself, for example on an explorer, before continuing.",
    incomplete:
      "The on-chain check of this account's DeFi positions could not be completed, so it may hold open positions that were not detected. Check the assets added to this account (its trustlines) yourself, for example on an explorer, before continuing.",
    confirm:
      "I checked the assets added to this account myself and confirmed none of them is an open DeFi position.",
  },
  issuerAck: {
    title: "This account issued assets that other accounts still hold.",
    confirm:
      "I understand that closing this account leaves the holders of its assets unable to redeem them.",
  },
  leaveAck: {
    unknownValue: "value unknown",
    value: (usd: string): string => `about $${usd}`,
    title: (where: string, value: string): string =>
      `LumenWipe cannot exit the ${where} position (${value}).`,
    instead: (protocol: string): string =>
      `To withdraw it instead, close it through ${protocol} and analyze this account again.`,
    writeFirst: "If it is worth something to you, write to us before you leave it behind:",
  },
  resumed: {
    title: (startedAt: string): string => `Continuing a close you started on ${startedAt}`,
    confirmed: "These transactions are confirmed, as recorded in this browser:",
    none: "This browser recorded no confirmed transaction for it.",
    reread: "The account was read again just now, so the plan below lists only what is left on it.",
    otherTitle: "A close of another account is saved in this browser",
    otherAccount: "Account:",
    continueThat: "Continue that close",
    recentTitle: "This account may be partly closed",
    recentActivity: (transactions: number, lastAt: string): string =>
      `${transactions === 1 ? "A transaction" : `${transactions} transactions`} on this account in the last 7 days removed entries the way a close does, the latest on ${lastAt}. If you started a close of it in another browser or tab, the plan below continues from what is left on the account.`,
  },
};

export type AnalyzeCopy = typeof en;

const es: AnalyzeCopy = {
  page: {
    status: {
      updating: "Actualizando el plan",
      analyzed: "Cuenta analizada",
      updated: "Plan actualizado",
    },
    analyzing: "Analizando la cuenta...",
    failed: "El análisis falló",
    tryAgain: "Intentar de nuevo",
    goBack: "Volver",
    backToEntry: "Volver a elegir la cuenta",
    heading: "Decide qué pasa con cada elemento",
    staleTitle: "Puede que el plan de abajo no refleje tu última respuesta",
    retry: "Reintentar",
    updatingPlan: "Actualizando el plan",
    readOnlyTitle: "Puedes ver esta cuenta, pero ahora mismo no cerrarla",
    readOnly:
      "El servicio que lista los saldos reclamables no responde. Lo que ves abajo se leyó de la red de Stellar, pero faltan los saldos reclamables que pueda haber, y un cierre podría dejarlos atrás. Vuelve a intentarlo en unos minutos.",
  },
  view: {
    building: "Preparando tu plan",
    buildingButton: "Preparando tu plan...",
    review: "Revisar el plan completo",
    whatItDoes: "Lo que hará este cierre",
    refresh: "Actualizar el plan",
    destination: "Destino",
    destinationReady: "Ya decidiste cada elemento. Ingresa a dónde debe ir el XLM recuperado.",
    destinationEarly:
      "Puedes ingresarlo ahora. El botón de abajo se habilita cuando decidas cada elemento de arriba.",
    jump: (left) =>
      left === 1 ? "Falta 1 decisión, ir a ella" : `Faltan ${left} decisiones, ir a la siguiente`,
    reasonsLabel: "Antes de poder revisar",
    undo: {
      restored: (count) => `Se restauró la respuesta anterior de ${nEs(count, "saldo", "saldos")}.`,
      cleared: (count) =>
        `${nEs(count, "saldo", "saldos")} ${formEs(count, "necesita", "necesitan")} una respuesta nueva: el plan ya no ofrece la anterior.`,
      kept: (count) =>
        `${nEs(count, "saldo respondido", "saldos respondidos")} desde entonces ${formEs(count, "conserva su", "conservan su")} respuesta.`,
      nothing: "No hay nada que deshacer.",
    },
  },
  reasons: {
    replanning: "El plan se está actualizando",
    stale: "Puede que el plan de abajo no refleje tu última respuesta",
    claimsUnknown:
      "No se pudieron leer los saldos reclamables de la cuenta. Vuelve a intentarlo en unos minutos",
    blockers: (count) =>
      count === 1 ? "Resuelve el bloqueo de arriba" : `Resuelve los ${count} bloqueos de arriba`,
    withheld:
      "No se pudo cargar el plan para los activos de esta cuenta. Actualiza para intentarlo de nuevo",
    open: (summary) => `Pendiente: ${summary}`,
    openKinds: {
      asset: (count) => nEs(count, "activo", "activos"),
      claim: (count) => nEs(count, "saldo reclamable", "saldos reclamables"),
      confirmation: (count) => nEs(count, "confirmación", "confirmaciones"),
    },
    unquoted: (code) =>
      `No hay una cotización disponible para cambiar ${code}, así que no se puede cambiar en este cierre. Elige otra respuesta para ese activo o actualiza el plan`,
    destinationEmpty: "Ingresa un destino",
    destinationInvalid: "Ingresa una dirección de Stellar válida como destino",
    destinationSelf: "El destino no puede ser la cuenta que estás cerrando",
    registryStale:
      "Las reglas de depósito de este exchange vencieron, así que no se puede usar como destino",
    registryDisputed:
      "No se pudieron confirmar ahora las reglas de memo de este exchange. Inténtalo más tarde o elige otro destino",
    memoTypeUnchosen: "Elige el tipo de memo que pide este exchange",
    memoTypeMismatch:
      "El tipo de memo que elegiste no coincide con las reglas de depósito de este exchange",
    memoMissing: "Este exchange exige un memo",
    memoInvalid: "El memo no es válido",
    acknowledge: "Confirma que el destino es una billetera que controlas",
    destinationUnchosen: "Elige a dónde lo envías",
    unknownExchange: "No podemos enviar directo a este exchange: envía a tu billetera",
    exchangeAsWallet: 'Esa dirección es de un exchange: elige "Un exchange"',
    ready: "Listo para revisar el plan completo",
    left: (count) =>
      `${formEs(count, "Falta", "Faltan")} ${nEs(count, "paso", "pasos")} antes de que puedas revisar el plan`,
  },
  chips: {
    needs: (count) => `Necesita tu respuesta (${count})`,
    done: "Listo",
    informational: "Informativo",
  },
  summary: {
    title: "Resumen de la cuenta",
    receive: "Recibirás alrededor de",
    at: "en",
    atLater: "en el destino que ingreses abajo",
    destinationAddress: "dirección de destino",
  },
  estimate: {
    feesExceed:
      "Las comisiones de red estimadas superan lo que cubriría el saldo de esta cuenta, así que puede que no llegue nada.",
    base: "Una estimación, después de las comisiones de red.",
    includesReserve: (xlm) =>
      `Incluye ${xlm} XLM que Stellar retiene en esta cuenta hasta que la cierras.`,
    swaps: "Cuenta lo mínimo que puede entregar cada cambio elegido.",
    pools: "Cuenta lo mínimo en XLM que puede devolver cada retiro de un pool.",
    unquoted: (count) =>
      count === 1
        ? "Deja fuera un cambio que no tiene estimación."
        : `Deja fuera ${count} cambios que no tienen estimación.`,
    flagged: (count) =>
      count === 1
        ? "Un cambio que confirmaste quedó marcado en su tarjeta: puede entregar mucho menos de lo que sugiere el precio actual del mercado."
        : `${count} cambios que confirmaste quedaron marcados en sus tarjetas: pueden entregar mucho menos de lo que sugiere el precio actual del mercado.`,
    uncomputedExits: (names) => `Deja fuera lo que paga salir de ${names}.`,
    exitName: (protocol, contract) => `la posición de ${protocol} en ${contract}`,
    exitsJoin: (names) =>
      names.length === 1
        ? names[0]!
        : `${names.slice(0, -1).join(", ")} y ${names[names.length - 1]}`,
    defiExits: "Deja fuera el XLM que pague salir de tus posiciones de DeFi.",
    lines: {
      balance: "Saldo de XLM",
      fees: "Comisiones de red",
      swaps: "Cambios a XLM, al menos",
      pools: "Retiros de pools, al menos",
      exits: "Salidas de DeFi, al menos",
      claims: "XLM reclamado",
      reserves: "de lo cual Stellar retiene hasta el cierre",
      total: "Recibirás alrededor de",
    },
  },
  blockers: {
    blocking: "No se puede continuar: hay bloqueos",
    verification: "Necesita verificación",
    learnMore: "Más información",
    verified: "Verificado on-chain",
    verifiedScope:
      "Esta comprobación cubre los protocolos de DeFi que LumenWipe reconoce hoy. Para buscar cualquier otra cosa que tenga esta cuenta, revísala en un explorador.",
    explorer: "Abrir en el explorador",
  },
  busy: {
    stop: "Dejar de esperar",
  },
  defiAck: {
    titleSweep: "Confirma para qué son los activos agregados a esta cuenta.",
    titleUnconfirmed:
      "No se pudieron confirmar los datos de las posiciones de DeFi de esta cuenta.",
    found:
      "Una comprobación directa on-chain encontró las posiciones de DeFi que se muestran abajo, pero no puede descartar una posición en un protocolo que LumenWipe no reconoce. Revisa tú mismo, por ejemplo en un explorador, los activos agregados a esta cuenta (sus trustlines) antes de continuar.",
    none: "Una comprobación directa on-chain no encontró posiciones de DeFi abiertas en los protocolos que LumenWipe reconoce hoy, pero no puede descartar una en un protocolo que no reconoce. Revisa tú mismo, por ejemplo en un explorador, los activos agregados a esta cuenta (sus trustlines) antes de continuar.",
    incomplete:
      "No se pudo completar la comprobación on-chain de las posiciones de DeFi de esta cuenta, así que puede tener posiciones abiertas que no se detectaron. Revisa tú mismo, por ejemplo en un explorador, los activos agregados a esta cuenta (sus trustlines) antes de continuar.",
    confirm:
      "Revisé yo mismo los activos agregados a esta cuenta y confirmé que ninguno es una posición de DeFi abierta.",
  },
  issuerAck: {
    title: "Esta cuenta emitió activos que otras cuentas todavía tienen.",
    confirm:
      "Entiendo que cerrar esta cuenta deja a quienes tienen sus activos sin poder canjearlos.",
  },
  leaveAck: {
    unknownValue: "valor desconocido",
    value: (usd) => `alrededor de $${usd}`,
    title: (where, value) => `LumenWipe no puede salir de la posición ${where} (${value}).`,
    instead: (protocol) =>
      `Para retirarla, ciérrala en ${protocol} y vuelve a analizar esta cuenta.`,
    writeFirst: "Si tiene valor para ti, escríbenos antes de dejarla atrás:",
  },
  resumed: {
    title: (startedAt) => `Continúas un cierre que empezaste el ${startedAt}`,
    confirmed: "Estas transacciones están confirmadas, según lo registrado en este navegador:",
    none: "Este navegador no registró ninguna transacción confirmada de este cierre.",
    reread:
      "La cuenta se volvió a leer ahora mismo, así que el plan de abajo lista solo lo que queda en ella.",
    otherTitle: "Hay un cierre de otra cuenta guardado en este navegador",
    otherAccount: "Cuenta:",
    continueThat: "Continuar ese cierre",
    recentTitle: "Puede que esta cuenta esté cerrada en parte",
    recentActivity: (transactions, lastAt) =>
      `${transactions === 1 ? "Una transacción" : `${transactions} transacciones`} de esta cuenta en los últimos 7 días ${transactions === 1 ? "quitó" : "quitaron"} entradas como lo hace un cierre, la última el ${lastAt}. Si empezaste a cerrarla en otro navegador o pestaña, el plan de abajo continúa desde lo que queda en la cuenta.`,
  },
};

/** The analyze page: the plan on screen, what is left to decide and what the close will pay. */
export const ANALYZE: Record<Locale, AnalyzeCopy> = { en, es };
