import { plural } from "@/lib/i18n/format";
import type { Locale } from "@/lib/i18n/locale";
import type { ReceiptOutcome } from "@/types/history";

const n = (count: number, one: string, other: string): string =>
  plural("en", count, { one, other });
const nEs = (count: number, one: string, other: string): string =>
  plural("es", count, { one, other });

const en = {
  groups: {
    positions: {
      title: "DeFi positions exited",
      summary: (positions: number, pools: number): string =>
        `${n(positions, "position", "positions")} in ${n(pools, "pool", "pools")}, settled and withdrawn before the close`,
    },
    signers: {
      title: "Other keys removed",
      summary: (count: number): string =>
        `${n(count, "extra key", "extra keys")} with access; only yours remained`,
      weight: (weight: number): string => `weight ${weight}`,
    },
    data: {
      title: "Saved data deleted",
      summary: (count: number): string =>
        `${n(count, "data entry", "data entries")} saved on the account`,
    },
    offers: {
      title: "Open orders cancelled",
      summary: (count: number): string =>
        n(count, "open buy or sell order", "open buy or sell orders"),
    },
    claims: {
      title: "Balances claimed",
      summary: (count: number): string => n(count, "claimable balance", "claimable balances"),
    },
    assets: {
      title: "Assets handled",
      summary: (count: number): string => `${n(count, "asset", "assets")} with a balance`,
      issuer: "returned to issuer",
      convert: "swapped to XLM",
      transfer: (destination: string): string => `sent to ${destination}`,
      transferUnknown: "sent to another account",
      leave: "left with this address",
      resolved: "resolved",
    },
    trustlines: {
      title: "Assets removed from the account",
      summary: (count: number): string => `${n(count, "asset", "assets")} added to the account`,
    },
    merge: {
      title: "Account closed and XLM sent",
      viaRelay: (destination: string): string =>
        `through the intermediate account to ${destination}`,
      direct: (destination: string): string => `to ${destination}`,
      unknown: "sent to the destination",
      destination: "destination",
      relayNote:
        "Your XLM went through a shared intermediate account, which passed it on to the exchange.",
      directNote: "The account was removed from Stellar and its XLM went to the destination.",
    },
  },
  receipt: {
    whatWasDone: "What was done",
    notRecorded: "Not recorded",
    groupsNotRecorded: "this receipt was saved before the details of each step were kept.",
    transaction: "Transaction",
    transactions: (count: number): string => `Transactions · ${count}`,
    hashOf: (label: string): string => `hash of ${label}`,
    transactionTarget: (hash: string): string => `transaction ${hash}`,
    source: "Source account",
    sourceLabel: "source account",
    destination: "Destination",
    destinationAddress: "destination address",
    memo: "Memo",
    noMemo: "None",
    fees: "Total fees paid",
    recorded: "Recorded",
    utc: (time: string): string => `${time} UTC`,
  },
  headline: {
    sentTo: "Sent to",
    viaRelay: "through the intermediate account",
    mergeLink: "View the close (account merge) on Stellar Expert",
    paymentLink: (exchange: string): string => `View the payment to ${exchange} on Stellar Expert`,
    paymentLinkUnnamed: "View the payment to the exchange on Stellar Expert",
    relayNote: (exchange: string): string =>
      `The funds went to ${exchange} in the same transaction that closed your account, through LumenWipe's shared intermediate account. On the explorer, look for the payment to ${exchange}, not the intermediate account's balance.`,
    relayNoteUnnamed:
      "The funds went to the exchange in the same transaction that closed your account, through LumenWipe's shared intermediate account. On the explorer, look for the payment to the exchange, not the intermediate account's balance.",
    reading: "Reading the amount received…",
    unavailable: "Amount not available - check the transaction on the explorer",
    newTab: "(opens in a new tab)",
    tryAgain: "Try again",
    notRecorded: "Amount received: not recorded",
    received: (amount: string): string => `Received ${amount} XLM`,
  },
  completion: {
    titleClosed: "Account closed | LumenWipe",
    titleIncomplete: "Close incomplete | LumenWipe",
    closed: "Account closed",
    closedBody: "All assets have been transferred and the account has been removed from Stellar.",
    notFinished: "Close not finished",
    resume: "Resume",
    incomplete: (confirmed: number, total: number): string =>
      `${confirmed} of ${total} transactions confirmed. The account still exists. Resume the close to finish it.`,
    saving: "Saving the receipt…",
    saved:
      "Receipt saved to this browser. You can open it again from the history icon in the navigation bar.",
    download: "Download receipt",
    saveFailed:
      "This browser could not keep the receipt, so it will not be in your history. Storage may be blocked or full, as in a private window. Download it now to keep a copy.",
    viewAccount: "View the account on Stellar Expert",
    newTab: " (opens in a new tab)",
  },
  saved: {
    title: "Receipt | LumenWipe",
    loading: "Loading the receipt…",
    keptHere:
      "Kept in this browser only. Deleting it from the history removes it from this device.",
    print: "Print or save as PDF",
    closedBody: "The closing transaction confirmed and the account was removed from Stellar.",
    incompleteBody:
      "This receipt was saved before the closing transaction confirmed. The close may have been finished since: the explorer shows the account as it is now.",
    notFound: "Receipt not found in this browser",
    notFoundBody:
      "Receipts are stored only in the browser that made them, and are never uploaded. This one is not here: it may have been made on another device or browser, or deleted from the history.",
    backToStart: "Back to the start",
    readFailed: "The receipt could not be read",
    readFailedBody:
      "This browser's storage could not be opened, which happens when it is blocked or in some private windows. Nothing is known about this receipt until it can be read.",
    tryAgain: "Try again",
  },
  noClose: {
    title: "No close to show here",
    body: "This page shows a close only while the tab that ran it is open, so a refresh or a new tab leaves it empty. When a close finishes, its receipt is kept in this browser: open it from the history icon in the navigation bar.",
    back: "Back to the start",
  },
  actions: {
    viewDestination: "View destination on Stellar Expert",
    viewDestinationOf: (account: string): string => ` - account ${account}, opens in a new tab`,
    closeAnother: "Close another account",
    accountTarget: (account: string): string => `account ${account}`,
    stellarView: "View on StellarView",
  },
  exports: {
    copy: "Copy summary",
    json: "Download JSON",
    csv: "Download CSV",
    copied: "Summary copied.",
    copyFailed: "Could not copy the summary. Download a file instead.",
  },
  history: {
    title: "Close history",
    close: "Close",
    loading: "Loading…",
    readFailed: "The history could not be read in this browser.",
    readFailedHint:
      "Storage may be blocked, as in some private windows. Any receipts saved here are not known until it can be read.",
    tryAgain: "Try again",
    empty: "No closes recorded yet.",
    emptyHint: "Completed account closes will appear here.",
    notFinished: " · not finished",
    sourceLabel: "source account",
    to: "to",
    destinationAddress: "destination address",
    confirm: "Confirm",
    cancel: "Cancel",
    delete: "Delete entry",
    deleteFailed:
      "This entry could not be deleted, so it is still saved in this browser. Try again.",
    received: "Amount received:",
    notRecorded: "not recorded",
    fees: "Total fees:",
    relay: " · through the intermediate account",
    open: "Open receipt",
    of: (date: string): string => `of ${date}`,
    footer: "History is stored locally in your browser and never leaves your device.",
  },
  text: {
    heading: "LumenWipe receipt",
    outcomes: {
      closed: "closed",
      incomplete: "incomplete",
    } satisfies Record<ReceiptOutcome, string>,
    outcome: "Outcome",
    network: "Network",
    completed: "Completed (UTC)",
    source: "Source account",
    destination: "Destination account",
    viaRelay: "Through the intermediate account",
    memo: "Memo",
    received: "XLM received",
    fees: "Fees",
    transactions: "Transactions:",
    yes: "yes",
    no: "no",
    none: "none",
    unknownType: "unknown type",
    notRecorded: "not recorded",
  },
};

export type ReceiptCopy = typeof en;

const es: ReceiptCopy = {
  groups: {
    positions: {
      title: "Posiciones de DeFi cerradas",
      summary: (positions, pools) =>
        `${nEs(positions, "posición", "posiciones")} en ${nEs(pools, "pool", "pools")}, liquidadas y retiradas antes del cierre`,
    },
    signers: {
      title: "Otras llaves quitadas",
      summary: (count) =>
        `${nEs(count, "llave extra", "llaves extra")} con permiso; quedó solo la tuya`,
      weight: (weight) => `peso ${weight}`,
    },
    data: {
      title: "Datos guardados borrados",
      summary: (count) => `${nEs(count, "dato guardado", "datos guardados")} en la cuenta`,
    },
    offers: {
      title: "Órdenes abiertas canceladas",
      summary: (count) =>
        nEs(count, "orden de compra o venta abierta", "órdenes de compra o venta abiertas"),
    },
    claims: {
      title: "Saldos reclamados",
      summary: (count) => nEs(count, "saldo reclamable", "saldos reclamables"),
    },
    assets: {
      title: "Activos resueltos",
      summary: (count) => `${nEs(count, "activo", "activos")} con saldo`,
      issuer: "devuelto al emisor",
      convert: "cambiado a XLM",
      transfer: (destination) => `enviado a ${destination}`,
      transferUnknown: "enviado a otra cuenta",
      leave: "se quedó con esta dirección",
      resolved: "resuelto",
    },
    trustlines: {
      title: "Activos quitados de la cuenta",
      summary: (count) => `${nEs(count, "activo agregado", "activos agregados")} a la cuenta`,
    },
    merge: {
      title: "Cuenta cerrada y XLM enviados",
      viaRelay: (destination) => `por la cuenta intermedia hacia ${destination}`,
      direct: (destination) => `hacia ${destination}`,
      unknown: "hacia el destino",
      destination: "destino",
      relayNote:
        "Tus XLM pasaron por una cuenta intermedia compartida, que los entregó al exchange.",
      directNote: "La cuenta se eliminó de Stellar y sus XLM llegaron al destino.",
    },
  },
  receipt: {
    whatWasDone: "Qué se hizo",
    notRecorded: "No registrado",
    groupsNotRecorded: "este recibo se guardó antes de que se registrara el detalle de cada paso.",
    transaction: "Transacción",
    transactions: (count) => `Transacciones · ${count}`,
    hashOf: (label) => `hash de ${label}`,
    transactionTarget: (hash) => `transacción ${hash}`,
    source: "Cuenta de origen",
    sourceLabel: "cuenta de origen",
    destination: "Destino",
    destinationAddress: "dirección de destino",
    memo: "Memo",
    noMemo: "Ninguno",
    fees: "Comisiones pagadas en total",
    recorded: "Registrado",
    utc: (time) => `${time}, hora UTC`,
  },
  headline: {
    sentTo: "Enviado a",
    viaRelay: "por la cuenta intermedia",
    mergeLink: "Ver el cierre (account merge) en Stellar Expert",
    paymentLink: (exchange) => `Ver el pago a ${exchange} en Stellar Expert`,
    paymentLinkUnnamed: "Ver el pago al exchange en Stellar Expert",
    relayNote: (exchange) =>
      `Los fondos llegaron a ${exchange} en la misma transacción que cerró tu cuenta, por la cuenta intermedia compartida de LumenWipe. En el explorador, busca el pago a ${exchange}, no el saldo de la cuenta intermedia.`,
    relayNoteUnnamed:
      "Los fondos llegaron al exchange en la misma transacción que cerró tu cuenta, por la cuenta intermedia compartida de LumenWipe. En el explorador, busca el pago al exchange, no el saldo de la cuenta intermedia.",
    reading: "Leyendo el monto recibido…",
    unavailable: "Monto no disponible: revisa la transacción en el explorador",
    newTab: "(se abre en una pestaña nueva)",
    tryAgain: "Intentar de nuevo",
    notRecorded: "Monto recibido: no registrado",
    received: (amount) => `El destino recibió ${amount} XLM`,
  },
  completion: {
    titleClosed: "Cuenta cerrada | LumenWipe",
    titleIncomplete: "Cierre incompleto | LumenWipe",
    closed: "Cuenta cerrada",
    closedBody: "Todos los activos se transfirieron y la cuenta se eliminó de Stellar.",
    notFinished: "El cierre no terminó",
    resume: "Reanudar",
    incomplete: (confirmed, total) =>
      `${confirmed} de ${total} transacciones confirmadas. La cuenta todavía existe. Reanuda el cierre para terminarlo.`,
    saving: "Guardando el recibo…",
    saved:
      "Recibo guardado en este navegador. Puedes abrirlo de nuevo desde el icono de historial en la barra de navegación.",
    download: "Descargar el recibo",
    saveFailed:
      "Este navegador no pudo guardar el recibo, así que no estará en tu historial. Puede que el almacenamiento esté bloqueado o lleno, como en una ventana privada. Descárgalo ahora para conservar una copia.",
    viewAccount: "Ver la cuenta en Stellar Expert",
    newTab: " (se abre en una pestaña nueva)",
  },
  saved: {
    title: "Recibo | LumenWipe",
    loading: "Cargando el recibo…",
    keptHere:
      "Se guarda solo en este navegador. Si lo borras del historial, se elimina de este dispositivo.",
    print: "Imprimir o guardar como PDF",
    closedBody: "La transacción de cierre se confirmó y la cuenta se eliminó de Stellar.",
    incompleteBody:
      "Este recibo se guardó antes de que se confirmara la transacción de cierre. Puede que el cierre haya terminado desde entonces: el explorador muestra la cuenta tal como está ahora.",
    notFound: "No se encontró el recibo en este navegador",
    notFoundBody:
      "Los recibos se guardan solo en el navegador que los creó y nunca se suben. Este no está aquí: puede que se haya creado en otro dispositivo o navegador, o que se haya borrado del historial.",
    backToStart: "Volver al inicio",
    readFailed: "No se pudo leer el recibo",
    readFailedBody:
      "No se pudo abrir el almacenamiento de este navegador, algo que pasa cuando está bloqueado o en algunas ventanas privadas. No se sabe nada de este recibo hasta que se pueda leer.",
    tryAgain: "Intentar de nuevo",
  },
  noClose: {
    title: "No hay ningún cierre para mostrar aquí",
    body: "Esta página muestra un cierre solo mientras la pestaña que lo ejecutó está abierta, así que al recargarla o abrir una pestaña nueva queda vacía. Cuando un cierre termina, su recibo se guarda en este navegador: ábrelo desde el icono de historial en la barra de navegación.",
    back: "Volver al inicio",
  },
  actions: {
    viewDestination: "Ver el destino en Stellar Expert",
    viewDestinationOf: (account) => ` - cuenta ${account}, se abre en una pestaña nueva`,
    closeAnother: "Cerrar otra cuenta",
    accountTarget: (account) => `cuenta ${account}`,
    stellarView: "Ver en StellarView",
  },
  exports: {
    copy: "Copiar el resumen",
    json: "Descargar JSON",
    csv: "Descargar CSV",
    copied: "Resumen copiado.",
    copyFailed: "No se pudo copiar el resumen. Descarga un archivo en su lugar.",
  },
  history: {
    title: "Historial de cierres",
    close: "Cerrar",
    loading: "Cargando…",
    readFailed: "No se pudo leer el historial en este navegador.",
    readFailedHint:
      "Puede que el almacenamiento esté bloqueado, como en algunas ventanas privadas. No se sabe qué recibos hay guardados aquí hasta que se pueda leer.",
    tryAgain: "Intentar de nuevo",
    empty: "Todavía no hay cierres registrados.",
    emptyHint: "Los cierres de cuentas completados aparecerán aquí.",
    notFinished: " · sin terminar",
    sourceLabel: "cuenta de origen",
    to: "hacia",
    destinationAddress: "dirección de destino",
    confirm: "Confirmar",
    cancel: "Cancelar",
    delete: "Borrar la entrada",
    deleteFailed:
      "No se pudo borrar esta entrada, así que sigue guardada en este navegador. Intenta de nuevo.",
    received: "Monto recibido:",
    notRecorded: "no registrado",
    fees: "Comisiones en total:",
    relay: " · por la cuenta intermedia",
    open: "Abrir el recibo",
    of: (date) => `del ${date}`,
    footer: "El historial se guarda localmente en tu navegador y nunca sale de tu dispositivo.",
  },
  text: {
    heading: "Recibo de LumenWipe",
    outcomes: {
      closed: "cerrada",
      incomplete: "incompleto",
    },
    outcome: "Resultado",
    network: "Red",
    completed: "Completado (UTC)",
    source: "Cuenta de origen",
    destination: "Cuenta de destino",
    viaRelay: "Por la cuenta intermedia",
    memo: "Memo",
    received: "XLM recibido",
    fees: "Comisiones",
    transactions: "Transacciones:",
    yes: "sí",
    no: "no",
    none: "ninguno",
    unknownType: "tipo desconocido",
    notRecorded: "no registrado",
  },
};

/** The explorers a receipt links each transaction to, by their own names in every language. */
export const EXPLORERS = { stellarExpert: "Stellar Expert", stellarView: "StellarView" } as const;

/** The copy of the completion screen, the receipt and the close history. */
export const RECEIPT: Record<Locale, ReceiptCopy> = { en, es };
