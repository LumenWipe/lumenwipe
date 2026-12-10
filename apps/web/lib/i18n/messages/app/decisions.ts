import { plural, pluralForm } from "@/lib/i18n/format";
import type { Locale } from "@/lib/i18n/locale";

/** An asset balance as a decision names it: its amount, unless the balance only arrives from a
 *  DeFi exit, where there is no amount yet. */
export interface Holding {
  code: string;
  balance: string;
  fromExit: boolean;
}

export type TokenUnconvertible = "metadata" | "quoteLimit" | "providerUnavailable" | "noRoute";

const n = (count: number, one: string, other: string): string =>
  plural("en", count, { one, other });
const nEs = (count: number, one: string, other: string): string =>
  plural("es", count, { one, other });
const formEs = (count: number, one: string, other: string): string =>
  pluralForm("es", count, { one, other });

const enHolding = ({ code, balance, fromExit }: Holding): string =>
  fromExit ? `my ${code}` : `my ${balance} ${code}`;
const enAmount = ({ code, balance, fromExit }: Holding, outcome: string): string =>
  fromExit
    ? `What this account's exit pays out in ${code} will be ${outcome}.`
    : `${balance} ${code} will be ${outcome}.`;

const esHolding = ({ code, balance, fromExit }: Holding): string =>
  fromExit ? `mis ${code}` : `mis ${balance} ${code}`;
const esAmount = ({ code, balance, fromExit }: Holding, outcome: string): string =>
  fromExit
    ? `Lo que pague en ${code} la salida de esta cuenta se ${outcome}.`
    : `Los ${balance} ${code} se ${outcome}.`;

const en = {
  intro: {
    lead: "The next screens decide what happens to each item in this account, then show the whole plan to review.",
    sentOnlyWhenSigned: "Nothing is sent until you sign at the end.",
    moreSentOnlyWhenSigned: "Nothing more is sent until you sign.",
    left: (count: number): string =>
      count === 0 ? "Every decision is made." : `${n(count, "decision", "decisions")} left.`,
  },
  asset: {
    legend: (code: string): string => `What happens to ${code}`,
    issuedBy: "Issued by",
    clawback: (code: string): string =>
      `The issuer of ${code} can reclaim this balance at any time, including before the close completes.`,
    transfer: (h: Holding): string => `Send ${enHolding(h)} to another account instead.`,
    transferNotice: (code: string): string =>
      `The receiving account must already hold a ${code} trustline. LumenWipe cannot add one for it, and the whole close fails if it cannot receive the balance.`,
    transferField: (code: string): string => `Destination account for ${code}`,
    transferPlaceholder: (code: string): string => `G... (an account that already holds ${code})`,
    sameAccount: "Use the same account I'm merging into",
    issuer: (h: Holding): string => `Return ${enHolding(h)} to the issuer.`,
    swap: (h: Holding): string => `Swap ${enHolding(h)} to XLM on the DEX.`,
    noQuote: "no swap quote",
    noQuoteBody: (code: string): string =>
      `No swap quote is available for ${code} right now, so it cannot be swapped in this close. Send it to another account, or refresh the plan to look for a quote again.`,
    toAnotherAccount: "another account",
    toIssuer: "its issuer",
    sent: (h: Holding): string => enAmount(h, `sent as ${h.code}, not swapped`),
    returned: (h: Holding): string =>
      `${enAmount(h, "returned to its issuer")} You give up these tokens.`,
    swapped: (h: Holding): string => enAmount(h, "swapped to XLM on the DEX"),
    swapEstimate: (about: string, least: string): string =>
      ` About ${about} XLM, at least ${least} XLM.`,
    noEstimate: " Estimate unavailable.",
    badges: { send: "Sending", return: "Returning", swap: "Converting" },
    outcome: {
      convert: (about: string): string => `Converts to about ${about} XLM through the DEX.`,
      convertNoEstimate: "Converts to XLM through the DEX.",
      noQuote: "Can't be converted right now: there is no swap quote. Choose what to do with it.",
      noRoute: "Can't be converted: no buyers on the DEX. Choose what to do with it.",
      dust: "Too small to convert. Choose what to do with it.",
      issuer: "Goes back to its issuer. You give up these tokens.",
      transfer: (code: string): string => `Goes to another account as ${code}.`,
      transferMerge: (code: string): string =>
        `Goes to the account you are merging into, as ${code}.`,
      transferOpen: "Choose the account to send it to.",
      checking: (code: string): string =>
        `Checking that the account you are merging into can receive ${code}.`,
    },
    refused: {
      destination_lacks_trustline: (code: string): string =>
        `The account you are merging into has no ${code} trustline, so it cannot receive this balance.`,
      destination_not_authorized: (code: string): string =>
        `The account you are merging into is not authorized by the issuer to hold ${code}.`,
      destination_limit_too_low: (code: string): string =>
        `The ${code} trustline of the account you are merging into has no room for this balance.`,
      transfer_destination_missing: (_code: string): string =>
        "The account you are merging into does not exist on the network yet.",
      destination_requires_memo: (_code: string): string =>
        "The account you are merging into needs a memo on every payment, which a transfer in a close cannot carry.",
      generic: (code: string): string => `The account you are merging into cannot receive ${code}.`,
      failed: (code: string): string =>
        `LumenWipe could not check whether the account you are merging into can receive ${code}.`,
    },
    waysOut: (code: string): string =>
      `Add a ${code} trustline in the receiving wallet and check again, return the balance to the issuer, or send it to another account.`,
    checkAgain: "Check again",
    dust: "too small to swap",
    noRoute: "no swap route on the DEX",
    dustBody: (h: Holding): string =>
      `${h.fromExit ? h.code : `${h.balance} ${h.code}`} is below the smallest amount the market will swap to XLM.`,
    noRouteBody: (h: Holding): string => `There is no way to swap ${enHolding(h)} to XLM.`,
    stuck:
      "A trustline with a balance cannot be removed, so the account cannot be closed while this balance remains. You can send these tokens to another account that holds them, or return them to the issuer and give them up.",
  },
  token: {
    highImpact: (pct: string): string =>
      `This swap delivers much less than the current market price suggests: a price impact of about ${pct}%.`,
    unknownImpact:
      "The price impact of this swap could not be measured, so it may deliver much less than the current market price suggests.",
    disagreement: (provider: string, amount: string, runnerUp: string, other: string): string =>
      `The two swap providers disagree by more than 10%: ${provider} quotes about ${amount} XLM, ${runnerUp} about ${other} XLM, so the better quote may not hold.`,
    unconvertible: {
      metadata:
        "This token does not report its symbol or decimals, so the balance is shown in raw units and cannot be exchanged for XLM.",
      quoteLimit:
        "This account holds more Soroban tokens than one plan prices, so this one was not quoted for an exchange.",
      providerUnavailable:
        "The swap providers did not answer in time, so this token could not be priced right now. Analyze again in a moment to see whether it can be exchanged.",
      noRoute: "There is no route to exchange this token for XLM.",
    } satisfies Record<TokenUnconvertible, string>,
    headlines: {
      transfer: "another account",
      leave: "stays with this address",
      convert: "XLM",
      open: "needs a decision",
    },
    convert: (balance: string, code: string): string => `Exchange my ${balance} ${code} for XLM.`,
    quote: (about: string, least: string, provider: string): string =>
      `About ${about} XLM, at least ${least} XLM, through ${provider}`,
    impact: (pct: string): string => `, at a price impact of about ${pct}%`,
    bestRoute: "Through the best available route.",
    confirm: (balance: string, code: string, least: string): string =>
      `I still want to exchange my ${balance} ${code} for at least ${least} XLM.`,
    transfer: (balance: string, code: string): string =>
      `Send my ${balance} ${code} to another account.`,
    noTrustline: "No trustline is needed.",
    transferPlaceholder: "G... (an account that exists)",
    transferHelper:
      "Not an exchange deposit address: a token transfer carries no deposit memo, so an exchange could not credit it.",
    leave: (balance: string, code: string): string =>
      `Leave my ${balance} ${code} with this address.`,
    leaveDetail:
      "The account closes anyway; these tokens stay out of reach unless this address is funded again.",
    fromExit: "Paid out when a position is exited",
    sorobanToken: "· Soroban token",
    contractAddress: (code: string): string => `${code} contract address`,
    bound:
      "Closing the account does not remove the balance: it stays bound to this key, out of reach unless the address is funded again. Send it to an account you control, or confirm that it stays.",
    badges: { swap: "Converting", send: "Sending", stays: "Stays", decide: "Undecided" },
  },
  claim: {
    legend: (amount: string, code: string, issuer: string | null): string =>
      `What happens to the ${amount} ${code} claimable balance${issuer ? ` issued by ${issuer}` : ""}`,
    claim: "Claim it.",
    claimDetail: (amount: string, code: string): string =>
      `Adds the ${amount} ${code} to your account.`,
    addTrustline: (code: string): string => `Add a ${code} trustline and claim it.`,
    addTrustlineDetail: (amount: string, code: string): string => `Recovers the ${amount} ${code}.`,
    forfeit: "Leave it unclaimed.",
    forfeitDetail: "Inaccessible to this account once it is merged.",
    forfeitWarning: "This balance will be unreachable once the account is merged.",
    unreadable: (amount: string, code: string): string =>
      `${amount} ${code}: the choices for this claimable balance could not be read. Refresh the plan to answer it.`,
    willForfeit: "This claimable balance will be left unclaimed.",
    willClaim: "This claimable balance will be claimed and added to your account.",
    noTrustline: "no trustline for this asset",
    unclaimable: "cannot be claimed in this close",
    noTrustlineBody: (code: string): string =>
      `This account is a claimant for this balance but holds no ${code} trustline. Add one to claim it, or leave it behind - it becomes permanently inaccessible once the account is merged.`,
    unclaimableBody:
      "This account cannot claim this balance in this close. Leaving it behind is the only answer, and it becomes permanently inaccessible once the account is merged.",
    condition: {
      until: (date: string): string => `Claimable until ${date}.`,
      and: " and ",
      or: " or ",
      beyondDeadline:
        "This balance has a claim condition beyond a simple deadline; verify it before proceeding.",
    },
  },
  claims: {
    bulkResult: (count: number, code: string, claim: boolean): string =>
      `Set ${n(count, `${code} balance`, `${code} balances`)} to ${claim ? "be claimed" : "be left unclaimed"}.`,
    answered: (done: number, total: number): string => `${done} of ${total} answered`,
    group: (code: string, issuer: string | null): string =>
      `${code} claimable balances${issuer ? ` issued by ${issuer}` : ""}`,
    count: (count: number): string => `· ${n(count, "balance", "balances")}`,
    total: (total: string, code: string): string => ` · ${total} ${code} in total`,
    issuedBy: "Issued by",
    claimAll: "Claim all",
    leaveAll: "Leave all unclaimed",
    own: (count: number): string =>
      count === 1
        ? "1 balance needs its own answer below."
        : `${count} balances need their own answer below.`,
    undo: "Undo",
    list: (count: number): string => `The ${n(count, "balance", "balances")}`,
  },
};

export type DecisionsCopy = typeof en;

const es: DecisionsCopy = {
  intro: {
    lead: "Las siguientes pantallas deciden qué pasa con cada elemento de esta cuenta y luego muestran el plan completo para revisarlo.",
    sentOnlyWhenSigned: "Nada se envía hasta que firmes al final.",
    moreSentOnlyWhenSigned: "No se envía nada más hasta que firmes.",
    left: (count) =>
      count === 0
        ? "Ya tomaste todas las decisiones."
        : `${nEs(count, "decisión pendiente", "decisiones pendientes")}.`,
  },
  asset: {
    legend: (code) => `Qué pasa con ${code}`,
    issuedBy: "Emitido por",
    clawback: (code) =>
      `El emisor de ${code} puede recuperar este saldo en cualquier momento, incluso antes de que termine el cierre.`,
    transfer: (h) => `Enviar ${esHolding(h)} a otra cuenta.`,
    transferNotice: (code) =>
      `La cuenta que recibe ya debe tener una trustline de ${code}. LumenWipe no puede agregarla por ella, y todo el cierre falla si no puede recibir el saldo.`,
    transferField: (code) => `Cuenta de destino para ${code}`,
    transferPlaceholder: (code) => `G... (una cuenta que ya tiene ${code})`,
    sameAccount: "Usar la misma cuenta con la que hago el merge",
    issuer: (h) => `Devolver ${esHolding(h)} al emisor.`,
    swap: (h) => `Cambiar ${esHolding(h)} a XLM en el DEX.`,
    noQuote: "sin cotización",
    noQuoteBody: (code) =>
      `No hay una cotización disponible para cambiar ${code} en este momento, así que no se puede cambiar en este cierre. Envíalo a otra cuenta o actualiza el plan para buscar una cotización de nuevo.`,
    toAnotherAccount: "otra cuenta",
    toIssuer: "su emisor",
    sent: (h) => esAmount(h, `enviará${h.fromExit ? "" : "n"} como ${h.code}, sin cambiar`),
    returned: (h) =>
      `${esAmount(h, `devolverá${h.fromExit ? "" : "n"} a su emisor`)} Renuncias a estos tokens.`,
    swapped: (h) => esAmount(h, `cambiará${h.fromExit ? "" : "n"} a XLM en el DEX`),
    swapEstimate: (about, least) => ` Alrededor de ${about} XLM, al menos ${least} XLM.`,
    noEstimate: " Estimación no disponible.",
    badges: { send: "Se envía", return: "Se devuelve", swap: "Se convierte" },
    outcome: {
      convert: (about) => `Se convierte en unos ${about} XLM a través del DEX.`,
      convertNoEstimate: "Se convierte en XLM a través del DEX.",
      noQuote:
        "No se puede convertir ahora: no hay una cotización de cambio. Elige qué hacer con él.",
      noRoute: "No se puede convertir: no hay compradores en el DEX. Elige qué hacer con él.",
      dust: "Es demasiado poco para convertirlo. Elige qué hacer con él.",
      issuer: "Vuelve a su emisor. Renuncias a estos tokens.",
      transfer: (code) => `Va a otra cuenta como ${code}.`,
      transferMerge: (code) => `Va a la cuenta en la que haces el merge, como ${code}.`,
      transferOpen: "Elige la cuenta a la que enviarlo.",
      checking: (code) =>
        `Comprobando que la cuenta en la que haces el merge puede recibir ${code}.`,
    },
    refused: {
      destination_lacks_trustline: (code) =>
        `La cuenta en la que haces el merge no tiene una trustline de ${code}, así que no puede recibir este saldo.`,
      destination_not_authorized: (code) =>
        `El emisor no autorizó a la cuenta en la que haces el merge a tener ${code}.`,
      destination_limit_too_low: (code) =>
        `La trustline de ${code} de la cuenta en la que haces el merge no tiene espacio para este saldo.`,
      transfer_destination_missing: () =>
        "La cuenta en la que haces el merge todavía no existe en la red.",
      destination_requires_memo: () =>
        "La cuenta en la que haces el merge pide un memo en cada pago, y una transferencia dentro de un cierre no puede llevarlo.",
      generic: (code) => `La cuenta en la que haces el merge no puede recibir ${code}.`,
      failed: (code) =>
        `LumenWipe no pudo comprobar si la cuenta en la que haces el merge puede recibir ${code}.`,
    },
    waysOut: (code) =>
      `Agrega una trustline de ${code} en la billetera que recibe y vuelve a comprobar, devuelve el saldo al emisor o envíalo a otra cuenta.`,
    checkAgain: "Comprobar de nuevo",
    dust: "demasiado poco para cambiar",
    noRoute: "sin ruta de cambio en el DEX",
    dustBody: (h) =>
      `${h.fromExit ? h.code : `${h.balance} ${h.code}`} está por debajo del monto mínimo que el mercado cambia a XLM.`,
    noRouteBody: (h) => `No hay forma de cambiar ${esHolding(h)} a XLM.`,
    stuck:
      "Una trustline con saldo no se puede quitar, así que la cuenta no se puede cerrar mientras quede este saldo. Puedes enviar estos tokens a otra cuenta que los tenga, o devolverlos al emisor y renunciar a ellos.",
  },
  token: {
    highImpact: (pct) =>
      `Este cambio entrega mucho menos de lo que sugiere el precio actual del mercado: un impacto en el precio de alrededor del ${pct}%.`,
    unknownImpact:
      "No se pudo medir el impacto en el precio de este cambio, así que puede entregar mucho menos de lo que sugiere el precio actual del mercado.",
    disagreement: (provider, amount, runnerUp, other) =>
      `Los dos proveedores de cambio difieren en más del 10%: ${provider} cotiza alrededor de ${amount} XLM y ${runnerUp} alrededor de ${other} XLM, así que la mejor cotización puede no mantenerse.`,
    unconvertible: {
      metadata:
        "Este token no indica su símbolo ni sus decimales, así que el saldo se muestra en unidades sin procesar y no se puede intercambiar por XLM.",
      quoteLimit:
        "Esta cuenta tiene más tokens de Soroban de los que un plan cotiza, así que este no se cotizó para un intercambio.",
      providerUnavailable:
        "Los proveedores de cambio no respondieron a tiempo, así que este token no se pudo cotizar ahora. Vuelve a analizar en un momento para ver si se puede intercambiar.",
      noRoute: "No hay una ruta para intercambiar este token por XLM.",
    },
    headlines: {
      transfer: "otra cuenta",
      leave: "se queda en esta dirección",
      convert: "XLM",
      open: "necesita una decisión",
    },
    convert: (balance, code) => `Intercambiar mis ${balance} ${code} por XLM.`,
    quote: (about, least, provider) =>
      `Alrededor de ${about} XLM, al menos ${least} XLM, a través de ${provider}`,
    impact: (pct) => `, con un impacto en el precio de alrededor del ${pct}%`,
    bestRoute: "Por la mejor ruta disponible.",
    confirm: (balance, code, least) =>
      `Igual quiero intercambiar mis ${balance} ${code} por al menos ${least} XLM.`,
    transfer: (balance, code) => `Enviar mis ${balance} ${code} a otra cuenta.`,
    noTrustline: "No hace falta una trustline.",
    transferPlaceholder: "G... (una cuenta que exista)",
    transferHelper:
      "No una dirección de depósito de un exchange: una transferencia de tokens no lleva memo de depósito, así que un exchange no podría acreditarla.",
    leave: (balance, code) => `Dejar mis ${balance} ${code} en esta dirección.`,
    leaveDetail:
      "La cuenta se cierra de todos modos; estos tokens quedan fuera de tu alcance salvo que esta dirección se vuelva a fondear.",
    fromExit: "Se paga al salir de una posición",
    sorobanToken: "· token de Soroban",
    contractAddress: (code) => `dirección del contrato de ${code}`,
    bound:
      "Cerrar la cuenta no elimina el saldo: queda ligado a esta clave, fuera de tu alcance salvo que la dirección se vuelva a fondear. Envíalo a una cuenta que controles o confirma que se queda.",
    badges: { swap: "Se convierte", send: "Se envía", stays: "Se queda", decide: "Sin decidir" },
  },
  claim: {
    legend: (amount, code, issuer) =>
      `Qué pasa con el saldo reclamable de ${amount} ${code}${issuer ? ` emitido por ${issuer}` : ""}`,
    claim: "Reclamarlo.",
    claimDetail: (amount, code) => `Suma los ${amount} ${code} a tu cuenta.`,
    addTrustline: (code) => `Agregar una trustline de ${code} y reclamarlo.`,
    addTrustlineDetail: (amount, code) => `Recupera los ${amount} ${code}.`,
    forfeit: "Dejarlo sin reclamar.",
    forfeitDetail: "Inaccesible para esta cuenta una vez que se haga el merge.",
    forfeitWarning:
      "Este saldo quedará fuera de alcance una vez que se haga el merge de la cuenta.",
    unreadable: (amount, code) =>
      `${amount} ${code}: no se pudieron leer las opciones de este saldo reclamable. Actualiza el plan para responderlo.`,
    willForfeit: "Este saldo reclamable quedará sin reclamar.",
    willClaim: "Este saldo reclamable se reclamará y se sumará a tu cuenta.",
    noTrustline: "sin trustline para este activo",
    unclaimable: "no se puede reclamar en este cierre",
    noTrustlineBody: (code) =>
      `Esta cuenta puede reclamar este saldo, pero no tiene una trustline de ${code}. Agrega una para reclamarlo o déjalo atrás: queda inaccesible para siempre una vez que se haga el merge de la cuenta.`,
    unclaimableBody:
      "Esta cuenta no puede reclamar este saldo en este cierre. Dejarlo atrás es la única respuesta, y queda inaccesible para siempre una vez que se haga el merge de la cuenta.",
    condition: {
      until: (date) => `Reclamable hasta el ${date}.`,
      and: " y ",
      or: " o ",
      beyondDeadline:
        "Este saldo tiene una condición de reclamo que va más allá de un simple plazo; verifícala antes de continuar.",
    },
  },
  claims: {
    bulkResult: (count, code, claim) =>
      `${formEs(count, "Se marcó", "Se marcaron")} ${nEs(count, `saldo de ${code}`, `saldos de ${code}`)} para ${claim ? "reclamar" : "dejar sin reclamar"}.`,
    answered: (done, total) => `${done} de ${total} respondidos`,
    group: (code, issuer) =>
      `Saldos reclamables de ${code}${issuer ? ` emitidos por ${issuer}` : ""}`,
    count: (count) => `· ${nEs(count, "saldo", "saldos")}`,
    total: (total, code) => ` · ${total} ${code} en total`,
    issuedBy: "Emitido por",
    claimAll: "Reclamar todos",
    leaveAll: "Dejar todos sin reclamar",
    own: (count) =>
      count === 1
        ? "1 saldo necesita su propia respuesta abajo."
        : `${count} saldos necesitan su propia respuesta abajo.`,
    undo: "Deshacer",
    list: (count) => `${formEs(count, "El", "Los")} ${nEs(count, "saldo", "saldos")}`,
  },
};

/** The decision cards: what happens to each asset, token and claimable balance. */
export const DECISIONS: Record<Locale, DecisionsCopy> = { en, es };
