import { plural } from "@/lib/i18n/format";
import type { Locale } from "@/lib/i18n/locale";

const n = (count: number, one: string, other: string): string =>
  plural("en", count, { one, other });
const nEs = (count: number, one: string, other: string): string =>
  plural("es", count, { one, other });

const en = {
  page: {
    back: "Back to analyze",
    heading: "Review the full plan",
    ready: (steps: number): string => `Plan ready to review: ${n(steps, "step", "steps")}.`,
    loading: "Loading the review",
  },
  view: {
    amountUnknown: "what is left of its balance",
    amountAfterFees: "what is left after fees, which may be nothing,",
    amountAbout: (xlm: string): string => `about ${xlm} XLM`,
    consent: (source: string, network: string, amount: string, destination: string): string =>
      `I confirm closing ${source} on ${network} and sending ${amount} to ${destination}`,
    withMemo: "with memo",
    refresh: "Refresh plan",
    resumed:
      "You are continuing a close you started earlier, so this plan lists only what is left on the account now.",
    contents: "What is on this account",
    fullPlan: "Full plan",
    nextHeading: "What happens next",
    signFirst: "You sign each transaction; nothing is sent until you do.",
    signMore: "You sign each transaction; nothing more is sent until you do.",
    irreversible:
      "Your first signature starts changes that cannot be undone, such as swaps, returns to issuer and removed trustlines.",
    stopResume:
      "If you stop midway the account stays open and partly cleaned up, and you can resume.",
    stop: "If you stop midway the account stays open and partly cleaned up.",
    finalWarning: "The final transaction permanently closes the account.",
    trust:
      "Before you sign each transaction, we check its destination, memo and operations against what you chose.",
    feesUnknown:
      "Network fees could not be estimated for this plan. They are paid from the account and deducted from what arrives.",
    feesLead: "Network fees: about",
    feesTail: ", paid from the account and deducted from what arrives.",
    destination: "Destination:",
    destinationAddress: "destination address",
    confirm: "Continue to signing",
    preparing: "Preparing...",
    tick: "Tick the box to continue",
    legalLead: "Terms and privacy apply:",
    terms: "Terms of Use",
    termsHref: "/terms",
    privacy: "Privacy Policy",
    privacyHref: "/privacy",
    and: "and",
    newTab: " (opens in a new tab)",
    same: "The plan is the same as the one you reviewed.",
    changedTitle: "The plan changed since you reviewed it",
    changedAgain: "Review it again, then tick the box to continue.",
    backToDecide: "Go back to decide",
    tryAgain: "Try again",
    noSummary: "Account summary unavailable - the plan below is still accurate.",
  },
  hero: {
    explorer: "Explorer",
    explorerOf: (label: string): string => `: the ${label} on Stellar Expert`,
    memoNone: "none",
    bytes: (count: number): string => `(${n(count, "byte", "bytes")})`,
    exchangeRefused: (name: string): string =>
      `Recognized exchange: ${name}. It needs LumenWipe's shared relay account, which the exchange list in this browser does not allow for it, so this close will not be signed.`,
    exchange: (name: string): string => `Recognized exchange: ${name}`,
    memoRequired: "deposit memo required",
    noMemoRequired: "no deposit memo required",
    viaRelay: "sent through LumenWipe's shared relay account within the same close.",
    straight: "sent straight to the exchange.",
    confirmedWallet:
      "A wallet you confirmed you control. If this is an exchange, the funds will be lost.",
    wallet:
      "LumenWipe does not recognize this address as an exchange. If it is one, the funds will be lost.",
    closing: "You are closing",
    accountClosed: "account being closed",
    sendingTo: "You are sending to",
    destinationAddress: "destination address",
    destination: "destination",
    lastChecked: (day: string): string => `Exchange list last checked ${day}.`,
    memo: "Memo",
    receive: "You will receive about",
    noEstimate: "The amount you will receive could not be estimated for this plan.",
  },
  steps: {
    order: "In order",
    type: "By type",
    listedAs: "How the plan is listed",
    destination: "Destination:",
    destinationAddress: "destination address",
    viaRelay: " · routed through the shared relay account",
    operations: (count: number): string => n(count, "operation", "operations"),
    feeUnavailable: "fee not available",
    feeAbout: (xlm: string): string => `fee about ${xlm} XLM`,
  },
  outcomes: {
    title: "What happens to each asset",
    convertNoMinimum:
      "Swapped to XLM: minimum not available, so the estimate below counts nothing for it.",
    convert: (xlm: string): string =>
      `Swapped to XLM: you receive at least ${xlm} XLM (the least the plan quoted).`,
    transferNone: "No destination recorded for this transfer.",
    sentTo: "Sent to",
    transferDestination: (code: string): string => `${code} transfer destination`,
    issuer: (holding: string): string =>
      `Returned to its issuer. You are giving up ${holding} permanently.`,
    leave: (holding: string): string =>
      `Left with this address. You are giving up ${holding}: it stays out of reach unless this address is funded again.`,
    claimInto: "Claimed into the account during the close.",
    claimed: (xlm: string): string => `Claimed: adds ${xlm} XLM to what you receive.`,
    forfeit: (holding: string): string =>
      `Left unclaimed. You are giving up ${holding}: it stays out of reach unless this address is funded again.`,
    undecided: "No choice recorded for this item.",
    claimable: (holding: string): string => `Claimable ${holding}`,
    symbolFromContract: "symbol set by the token contract",
    givenUp: "Given up",
    arrives: "arrives during the close",
    issuedBy: "Issued by",
    issuerAddress: (code: string): string => `${code} issuer address`,
    contract: "Contract",
    contractAddress: (code: string): string => `${code} contract address`,
    noEstimate: "The amount you will receive could not be estimated for this plan.",
    how: "How we calculate this: your XLM balance, less the network fees, plus the least each swap may deliver, plus the least XLM each pool withdrawal returns, plus the XLM this close claims.",
  },
  changes: {
    stepCount: (after: number, before: number): string =>
      `The plan now has ${n(after, "step", "steps")} instead of ${before}.`,
    steps: "The steps of the plan or their network fees changed.",
    transactionsUnknown: "The number of transactions to sign changed.",
    transactions: (after: number, before: number): string =>
      `You will now sign about ${n(after, "transaction", "transactions")} instead of ${before}.`,
    xlm: (amount: string): string => `about ${amount} XLM`,
    unestimated: "an amount that could not be estimated",
    net: (after: string, before: string): string =>
      `The least you will receive is now ${after}, where it was ${before}.`,
    amounts: "The amount of an asset or a claimable balance on the account changed.",
    authority: "The account's signers, thresholds or sponsorships changed.",
    newDecision: (count: number): string =>
      count === 1
        ? "The plan now includes a choice it did not have before, with its default answer."
        : `The plan now includes ${count} choices it did not have before, with their default answers.`,
  },
  prepared: {
    now: "Plan prepared just now",
    minutes: (minutes: number): string => `Plan prepared ${minutes} min ago`,
    hour: "Plan prepared over an hour ago",
  },
  transactionCount: {
    unknown: "At least 1 transaction to sign. The exact number is known once signing starts.",
    about: (count: number): string =>
      `About ${n(count, "transaction", "transactions")} to sign (this can change if your account changes).`,
  },
  multisig: {
    unreachable:
      "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser.",
    keysHereToo: "Its keys must also sign here, in this browser, during this close.",
    all: (keys: number): string => `all ${keys} of its keys`,
    atLeast: (needed: number, keys: number): string =>
      `at least ${needed} of its ${n(keys, "key", "keys")}`,
    forClose: " for this close",
    onTransactions: (count: number): string =>
      `, on ${n(count, "transaction", "transactions")} of this close`,
    needs: (who: string, where: string): string =>
      `This account needs signatures from ${who}${where}.`,
    hereOnly: (needed: number): string =>
      `These ${needed} must sign here, in this browser, during this close.`,
    during: (needed: number): string => `These ${needed} sign during this close.`,
    masterSigns: (key: string): string =>
      `One transaction removes the other signers without closing the account, so the master key, ${key}, must sign it. After it, the master key alone completes the close.`,
    masterOneOf: (key: string, needed: number): string =>
      `One transaction removes the other signers without closing the account, so the master key, ${key}, must be one of these ${needed}. After it, the master key alone completes the close.`,
    masterIf: (key: string): string =>
      `If a transaction removes the other signers before the final transaction, the master key, ${key}, must sign it as well.`,
    hashX: (count: number): string =>
      `It also has ${n(count, "hash(x) signer", "hash(x) signers")}. A preimage is entered in this browser, and only on the step that removes its own signer.`,
    preAuth: (count: number): string =>
      `It also has ${n(count, "pre-authorized transaction signer", "pre-authorized transaction signers")}. ${count === 1 ? "It is" : "Each is"} used by submitting that exact transaction in this browser, not by signing.`,
    signedPayload: (count: number): string =>
      `It also has ${n(count, "signed-payload signer", "signed-payload signers")}, which cannot sign in LumenWipe.`,
    deviceCannotAdd:
      "Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
    deviceNone:
      "Another device can sign only a transaction that just removes the other signers, and this close has none.",
    deviceUnknown:
      "If a transaction of this close only removes the other signers, the other keys can sign it on another device after the master key signs it here; every other transaction is signed here, in this browser.",
    deviceRemoval:
      'On that transaction the master key signs here first, and the other keys can sign here or on another device, under "Sign on another device".',
    othersHere: "Its other transactions that need several keys are signed here, in this browser.",
  },
};

export type ReviewCopy = typeof en;

const es: ReviewCopy = {
  page: {
    back: "Volver al análisis",
    heading: "Revisa el plan completo",
    ready: (steps) => `Plan listo para revisar: ${nEs(steps, "paso", "pasos")}.`,
    loading: "Cargando la revisión",
  },
  view: {
    amountUnknown: "lo que quede de su saldo",
    amountAfterFees: "lo que quede después de las comisiones, que puede ser nada,",
    amountAbout: (xlm) => `unos ${xlm} XLM`,
    consent: (source, network, amount, destination) =>
      `Confirmo que cierro ${source} en ${network} y envío ${amount} a ${destination}`,
    withMemo: "con el memo",
    refresh: "Actualizar el plan",
    resumed:
      "Estás continuando un cierre que empezaste antes, así que este plan muestra solo lo que queda ahora en la cuenta.",
    contents: "Qué hay en esta cuenta",
    fullPlan: "Plan completo",
    nextHeading: "Qué pasa después",
    signFirst: "Tú firmas cada transacción; nada se envía hasta que lo hagas.",
    signMore: "Tú firmas cada transacción; no se envía nada más hasta que lo hagas.",
    irreversible:
      "Tu primera firma inicia cambios que no se pueden deshacer, como los swaps, las devoluciones al emisor y las trustlines (líneas de confianza con un emisor de activos) que se quitan.",
    stopResume:
      "Si te detienes a mitad de camino, la cuenta queda abierta y parcialmente limpia, y puedes reanudar.",
    stop: "Si te detienes a mitad de camino, la cuenta queda abierta y parcialmente limpia.",
    finalWarning: "La última transacción cierra la cuenta para siempre.",
    trust:
      "Antes de que firmes cada transacción, comprobamos que su destino, su memo y sus operaciones coincidan con lo que elegiste.",
    feesUnknown:
      "No se pudieron estimar las comisiones de red de este plan. Se pagan desde la cuenta y se descuentan de lo que llega.",
    feesLead: "Comisiones de red: unos",
    feesTail: ", pagadas desde la cuenta y descontadas de lo que llega.",
    destination: "Destino:",
    destinationAddress: "dirección de destino",
    confirm: "Continuar a la firma",
    preparing: "Preparando...",
    tick: "Marca la casilla para continuar",
    legalLead: "Se aplican los términos y la privacidad:",
    terms: "Términos de uso",
    termsHref: "/es/terms",
    privacy: "Política de privacidad",
    privacyHref: "/es/privacy",
    and: "y",
    newTab: " (se abre en una pestaña nueva)",
    same: "El plan es el mismo que revisaste.",
    changedTitle: "El plan cambió desde que lo revisaste",
    changedAgain: "Revísalo de nuevo y marca la casilla para continuar.",
    backToDecide: "Volver a decidir",
    tryAgain: "Intentar de nuevo",
    noSummary: "El resumen de la cuenta no está disponible. El plan de abajo sigue siendo exacto.",
  },
  hero: {
    explorer: "Explorador",
    explorerOf: (label) => `: ${label} en Stellar Expert`,
    memoNone: "ninguno",
    bytes: (count) => `(${nEs(count, "byte", "bytes")})`,
    exchangeRefused: (name) =>
      `Exchange reconocido: ${name}. Necesita la relay account (cuenta intermedia que reenvía el saldo) compartida de LumenWipe, que la lista de exchanges de este navegador no permite para él, así que este cierre no se firmará.`,
    exchange: (name) => `Exchange reconocido: ${name}`,
    memoRequired: "requiere memo de depósito",
    noMemoRequired: "no requiere memo de depósito",
    viaRelay:
      "se envía a través de la relay account (cuenta intermedia que reenvía el saldo) compartida de LumenWipe dentro del mismo cierre.",
    straight: "se envía directo al exchange.",
    confirmedWallet:
      "Una billetera que confirmaste que controlas. Si es un exchange, los fondos se perderán.",
    wallet:
      "LumenWipe no reconoce esta dirección como un exchange. Si lo es, los fondos se perderán.",
    closing: "Vas a cerrar",
    accountClosed: "la cuenta que se cierra",
    sendingTo: "Vas a enviar a",
    destinationAddress: "dirección de destino",
    destination: "el destino",
    lastChecked: (day) => `La lista de exchanges se revisó por última vez el ${day}.`,
    memo: "Memo",
    receive: "Recibirás unos",
    noEstimate: "No se pudo estimar el monto que recibirás con este plan.",
  },
  steps: {
    order: "En orden",
    type: "Por tipo",
    listedAs: "Cómo se muestra el plan",
    destination: "Destino:",
    destinationAddress: "dirección de destino",
    viaRelay: " · a través de la relay account compartida",
    operations: (count) => nEs(count, "operación", "operaciones"),
    feeUnavailable: "comisión no disponible",
    feeAbout: (xlm) => `comisión de unos ${xlm} XLM`,
  },
  outcomes: {
    title: "Qué pasa con cada activo",
    convertNoMinimum:
      "Se cambia a XLM: no hay un mínimo disponible, así que la estimación de abajo no cuenta nada por él.",
    convert: (xlm) =>
      `Se cambia a XLM: recibes al menos ${xlm} XLM (lo mínimo que cotizó el plan).`,
    transferNone: "No hay un destino registrado para esta transferencia.",
    sentTo: "Se envía a",
    transferDestination: (code) => `destino de la transferencia de ${code}`,
    issuer: (holding) => `Se devuelve a su emisor. Renuncias a ${holding} para siempre.`,
    leave: (holding) =>
      `Se queda con esta dirección. Renuncias a ${holding}: queda fuera de tu alcance salvo que esta dirección se vuelva a fondear.`,
    claimInto: "Se reclama en la cuenta durante el cierre.",
    claimed: (xlm) => `Se reclama: suma ${xlm} XLM a lo que recibes.`,
    forfeit: (holding) =>
      `Queda sin reclamar. Renuncias a ${holding}: queda fuera de tu alcance salvo que esta dirección se vuelva a fondear.`,
    undecided: "No hay una elección registrada para este elemento.",
    claimable: (holding) => `Reclamable: ${holding}`,
    symbolFromContract: "símbolo definido por el contrato del token",
    givenUp: "Renunciado",
    arrives: "llega durante el cierre",
    issuedBy: "Emitido por",
    issuerAddress: (code) => `dirección del emisor de ${code}`,
    contract: "Contrato",
    contractAddress: (code) => `dirección del contrato de ${code}`,
    noEstimate: "No se pudo estimar el monto que recibirás con este plan.",
    how: "Cómo lo calculamos: tu saldo de XLM, menos las comisiones de red, más lo mínimo que puede entregar cada swap, más lo mínimo de XLM que devuelve cada retiro de un pool, más el XLM que reclama este cierre.",
  },
  changes: {
    stepCount: (after, before) =>
      `El plan ahora tiene ${nEs(after, "paso", "pasos")} en lugar de ${before}.`,
    steps: "Cambiaron los pasos del plan o sus comisiones de red.",
    transactionsUnknown: "Cambió el número de transacciones que vas a firmar.",
    transactions: (after, before) =>
      `Ahora vas a firmar unas ${nEs(after, "transacción", "transacciones")} en lugar de ${before}.`,
    xlm: (amount) => `unos ${amount} XLM`,
    unestimated: "un monto que no se pudo estimar",
    net: (after, before) =>
      `Lo mínimo que recibirás ahora es ${after}, cuando antes era ${before}.`,
    amounts: "Cambió el monto de un activo o de un saldo reclamable de la cuenta.",
    authority: "Cambiaron los signers, los umbrales o los patrocinios de la cuenta.",
    newDecision: (count) =>
      count === 1
        ? "El plan ahora incluye una elección que antes no tenía, con su respuesta predeterminada."
        : `El plan ahora incluye ${count} elecciones que antes no tenía, con sus respuestas predeterminadas.`,
  },
  prepared: {
    now: "Plan preparado hace un momento",
    minutes: (minutes) => `Plan preparado hace ${minutes} min`,
    hour: "Plan preparado hace más de una hora",
  },
  transactionCount: {
    unknown:
      "Al menos 1 transacción para firmar. El número exacto se sabe cuando empieza la firma.",
    about: (count) =>
      `Unas ${nEs(count, "transacción", "transacciones")} para firmar (puede cambiar si tu cuenta cambia).`,
  },
  multisig: {
    unreachable:
      "Las claves de esta cuenta no alcanzan por sí solas el peso de firma que necesita este cierre. También necesita sus signers hash(x) o de transacción preautorizada, usados en este navegador.",
    keysHereToo: "Sus claves también deben firmar aquí, en este navegador, durante este cierre.",
    all: (keys) => `sus ${keys} claves`,
    atLeast: (needed, keys) => `al menos ${needed} de sus ${nEs(keys, "clave", "claves")}`,
    forClose: " para este cierre",
    onTransactions: (count) => `, en ${nEs(count, "transacción", "transacciones")} de este cierre`,
    needs: (who, where) => `Esta cuenta necesita firmas de ${who}${where}.`,
    hereOnly: (needed) =>
      `Estas ${needed} deben firmar aquí, en este navegador, durante este cierre.`,
    during: (needed) => `Estas ${needed} firman durante este cierre.`,
    masterSigns: (key) =>
      `Una transacción quita los demás signers sin cerrar la cuenta, así que la clave maestra, ${key}, debe firmarla. Después de ella, la clave maestra sola completa el cierre.`,
    masterOneOf: (key, needed) =>
      `Una transacción quita los demás signers sin cerrar la cuenta, así que la clave maestra, ${key}, debe ser una de estas ${needed}. Después de ella, la clave maestra sola completa el cierre.`,
    masterIf: (key) =>
      `Si una transacción quita los demás signers antes de la transacción final, la clave maestra, ${key}, también debe firmarla.`,
    hashX: (count) =>
      `También tiene ${nEs(count, "signer hash(x)", "signers hash(x)")}. La preimagen se ingresa en este navegador, y solo en el paso que quita su propio signer.`,
    preAuth: (count) =>
      `También tiene ${nEs(count, "signer de transacción preautorizada", "signers de transacción preautorizada")}. ${count === 1 ? "Se usa" : "Cada uno se usa"} enviando esa transacción exacta en este navegador, no firmando.`,
    signedPayload: (count) =>
      `También tiene ${nEs(count, "signer de signed payload", "signers de signed payload")}, ${count === 1 ? "que no puede" : "que no pueden"} firmar en LumenWipe.`,
    deviceCannotAdd:
      "Otro dispositivo no puede agregar el peso que falta: solo firma con claves, y las claves de esta cuenta no lo alcanzan por sí solas.",
    deviceNone:
      "Otro dispositivo solo puede firmar una transacción que únicamente quita los demás signers, y este cierre no tiene ninguna.",
    deviceUnknown:
      "Si una transacción de este cierre solo quita los demás signers, las demás claves pueden firmarla en otro dispositivo después de que la clave maestra la firme aquí; cualquier otra transacción se firma aquí, en este navegador.",
    deviceRemoval:
      'En esa transacción la clave maestra firma primero aquí, y las demás claves pueden firmar aquí o en otro dispositivo, en "Firmar en otro dispositivo".',
    othersHere:
      "Sus otras transacciones que necesitan varias claves se firman aquí, en este navegador.",
  },
};

/** The copy of the review screen. */
export const REVIEW: Record<Locale, ReviewCopy> = { en, es };
