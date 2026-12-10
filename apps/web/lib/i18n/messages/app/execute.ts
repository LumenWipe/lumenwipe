import { plural } from "@/lib/i18n/format";
import type { Locale } from "@/lib/i18n/locale";
import type { SignerKind } from "@/hooks/useActiveSigner";
import type { ProgressWait } from "@/lib/execution/progress";

/** Where a wallet shows its signing prompt. */
export type PromptPlace = "app" | "extension" | "window" | "device" | "any";

/** A step's status as its row reads it. */
export type StepStatusName =
  | "confirmed"
  | "failed"
  | "skipped"
  | "signing"
  | "notSigned"
  | "confirming"
  | "sentNotConfirmed"
  | "waiting";

/** The kinds of ledger entry a sponsorship revoke names. */
export type SponsoredEntryKind = "account" | "trustline" | "offer" | "data_entry" | "signer";

type ProgressAction = Exclude<ProgressWait, "preparing" | "checking">;

const n = (count: number, one: string, other: string): string =>
  plural("en", count, { one, other });
const nEs = (count: number, one: string, other: string): string =>
  plural("es", count, { one, other });

const en = {
  page: {
    leave: "Leave and resume later",
    back: "Back to analyze",
    heading: "Executing plan",
  },
  leave: {
    title: "Leave this close?",
    close: "A close is in progress. Leaving stops signing; you can resume later.",
    inFlight:
      "A transaction of this close may still be on its way to the network. Leaving signs nothing more, and the start page checks its outcome when you come back.",
    stay: "Stay",
    leave: "Leave",
  },
  mergeConfirm: {
    title: "Close this account for good?",
    body: "The account you are closing will no longer exist, and its XLM cannot be sent back from it.",
    check: "Check both addresses and the memo before you continue.",
    sendingTo: "Sending to",
    cancel: "Cancel",
    confirm: "Close the account and sign",
    confirmSend: "Close the account and send",
  },
  wizard: {
    signerKinds: {
      wallet: "wallet",
      "secret-key": "secret key",
      "hash-x": "hash(x) preimage for",
    } satisfies Record<SignerKind, string>,
    alreadySigned: "This signer already signed. Connect or enter a different signer.",
    notStillNeeded:
      "This signer is not one this transaction still needs. Connect or enter a different signer.",
    notASigner: "This key cannot sign for this account. Connect or enter a signer of this account.",
    modes: {
      wallet: "Connect wallet",
      key: "Use secret key (advanced)",
    },
    working: "Working…",
    moreSignatures: (collected: number, required: number): string =>
      `More signatures needed. ${collected} of ${required} signing weight collected.`,
    noPlan: "No execution plan found. Please go back and analyze your account.",
    signingWith: "Signing with",
    walletMismatch: (wallet: string): string =>
      `Connected to ${wallet}, but this isn't one of this account's known signers. Disconnect and reconnect a wallet that can sign for it.`,
    howToSign: "How to sign",
    keyLoaded: "Secret key loaded for this session",
    key: "Key",
    forgetKey: "Forget key",
    steps: "Steps",
    allSteps: "All steps",
    heading: "Sign & execute the close",
    lede: "LumenWipe signs each transaction in your browser and submits it through the API. Your key never leaves this device.",
    trust:
      "Before you sign each transaction, your browser checks its destination, memo and what it does with each asset against what you chose, and does not sign it if anything does not match.",
    permanent: "This action is permanent and irreversible.",
    removed: "The account will be removed from the Stellar ledger and its balance sent to",
    viaRelay: " through the exchange relay account.",
    direct: ".",
    verify: "Verify it carefully.",
    viewDestination: "View the destination on Stellar Expert",
    newTab: "(opens in a new tab)",
    preAuthConfirmed: "Your pre-authorized transaction is confirmed on the network:",
    viewIt: "View it on Stellar Expert",
    addSignature: "Add signature",
    failed: "The close could not be completed.",
    reference: "Reference:",
    changeSigner: "Change wallet or key",
    retry: "Retry",
    safeToRetry:
      "Safe to retry. LumenWipe re-reads your account first, so a confirmed transaction is never sent twice.",
    multisigWeight: (weight: number): string =>
      `This is a multisig account: completing the close needs a total signing weight of ${weight}. Sign with one signer, then the next.`,
    multisigRules:
      "A step that removes signers before the merge must include the account's master key, and a preimage is only used on a step that removes its own signer.",
    perTransaction: (count: number | null): string =>
      count !== null
        ? `Each transaction needs that full weight on its own, so expect to sign up to ${count} time${count === 1 ? "" : "s"} with each signer.`
        : "Each transaction needs that full weight on its own, so expect to sign once per transaction with each signer.",
    weight: (weight: number): string => `· weight ${weight}`,
    understand:
      "I understand this permanently closes the account and sends its balance to the destination above.",
    execute: "Sign & execute close",
  },
  sidebar: {
    label: "Plan steps",
    status: {
      confirmed: "Confirmed",
      failed: "Failed",
      skipped: "Skipped",
      signing: "Signing",
      notSigned: "Not signed",
      confirming: "Confirming",
      sentNotConfirmed: "Sent, not confirmed",
      waiting: "Waiting",
    } satisfies Record<StepStatusName, string>,
    viewTransaction: (hash: string): string =>
      `View transaction ${hash} on Stellar Expert (opens in a new tab)`,
    transactionHash: (hash: string): string => `transaction hash ${hash}`,
  },
  preSign: {
    title: "What your wallet is asking you to sign",
    destination: "Destination",
    noMerge: "No account merge in this transaction",
    operations: "Operations",
    hash: "Transaction hash",
    hashNote: "If your wallet shows a transaction hash, it starts and ends with these characters.",
    guidance: {
      app: "Approve it in the wallet app on your phone. Before you do, check there that the destination and the number of operations match the ones below.",
      extension:
        "Approve it in your wallet's browser extension. Before you do, check there that the destination and the number of operations match the ones below.",
      window:
        "Your wallet opens its own window. Before you approve there, check that the destination and the number of operations match the ones below.",
      device:
        "Approve it on your Ledger. Before you do, check on the device that the destination and the number of operations match the ones below. If it shows a hash instead, compare it: it must start and end with the characters below.",
      any: "Approve it in your wallet. Before you do, check there that the destination and the number of operations match the ones below.",
    } satisfies Record<PromptPlace, string>,
  },
  progress: {
    stillWaiting: "Still waiting. Do not close this tab.",
    preparing: "Preparing transactions…",
    checking: "Checking the network…",
    actions: {
      verifying: "checking it matches your choices",
      wallet: "approve in your wallet",
      "wallet-app": "approve in your wallet app",
      key: "signing with your key",
      preimage: "signing with your preimage",
      relay: "getting the relay account's signature",
      sponsor: "requesting a sponsored fee",
      network: "confirming on Stellar (usually under 10 seconds)",
      confirmed: "confirmed",
    } satisfies Record<ProgressAction, string>,
    transaction: (at: number, total: number, atLeast: boolean, action: string): string =>
      `Transaction ${at} of ${atLeast ? "at least " : ""}${total}: ${action}`,
    inProgress: "In progress",
  },
  unconfirmed: {
    hash: "Transaction hash:",
    checkAgain: "Check again",
  },
  signing: {
    needs: (remaining: number, collected: number, required: number): string =>
      `This account needs ${remaining} more signing weight before it can be submitted (${collected} of ${required} collected).`,
    weightLabel: "Signature weight",
    collected: (collected: number, required: number): string =>
      `${collected} of ${required} signature weight collected`,
    signed: "Signed",
    signedWeight: (weight: number): string => `· signed, weight ${weight}`,
    needMore: (remaining: number): string => `Need ${remaining} more of:`,
    signerWeight: (key: string, weight: number): string => `${key} (weight ${weight})`,
    unsatisfiable: (count: number, blocked: boolean): string =>
      `${count} signer${count === 1 ? "" : "s"} on this account use a signature method LumenWipe can't yet contribute automatically${blocked ? " - this close cannot complete until manual support for them ships." : "."}`,
  },
  hashX: {
    weight: (weight: number): string => `· weight ${weight}`,
    explain:
      'This is a hash(x) signer - its key is the hash of a secret value (a "preimage"), not a wallet address, so no connected wallet or secret key can sign for it. If you know the preimage, enter it below to contribute this signer\'s weight.',
    published:
      "Entering the preimage publishes it on the ledger, where anyone can read it. It is only used on a step that removes this signer.",
    placeholder: "hex-encoded preimage",
    apply: "Apply preimage",
    matches: "Preimage matches - contributing this signer's weight.",
  },
  preAuth: {
    weight: (weight: number): string => `· weight ${weight}`,
    explain:
      "This is a pre-auth-tx signer - its key is the hash of one exact transaction you authorized in advance, not a wallet address. It contributes weight only by that exact transaction being submitted, not by signing anything now. If you already hold a transaction you pre-authorized for this close, paste it below.",
    notVerified:
      "This transaction was not built or verified by LumenWipe the way the rest of this flow's transactions are. You are responsible for having reviewed its contents yourself before submitting it here.",
    xdrLabel: "Pre-authorized transaction XDR",
    placeholder: "paste the pre-authorized transaction XDR",
    review: "Review transaction",
    does: "What this transaction does",
    source: "Source account:",
    operations: (count: number): string => `${count} operation${count === 1 ? "" : "s"}:`,
    operationsLabel: "Operations",
    actingAs: (source: string): string => ` (acting as ${source})`,
    mergeDestination: "Merge destination:",
    noMerge: "none, this transaction does not merge an account",
    memo: "Memo:",
    fee: (xlm: string): string => `Fee: ${xlm} XLM`,
    sequence: (sequence: string): string => `Sequence number: ${sequence}`,
    valid: (validity: string): string => `Valid: ${validity}`,
    submitting: "Submitting…",
    submit: "Submit pre-authorized transaction",
    back: "Back",
    confirmed: "Pre-authorized transaction confirmed on the network.",
  },
  cosign: {
    title: "Sign on another device",
    fingerprint: "Characters to read out",
    timeLeft: "Time left",
    seconds: (seconds: number): string => `${seconds} seconds`,
    tellLead:
      "Send the request to the cosigner, then read them the characters above by voice or another channel. Tell them: open",
    tellTail: (seconds: number): string =>
      `yourself, in a browser, by typing it. Do not open a link you were sent. Type this account address, then import the request. Before you sign, type the 16 characters I read to you. This request expires in ${seconds} seconds.`,
    save: "Save request file",
    copy: "Copy request",
    copied: "Request copied.",
    copyFailed: "Could not copy. Save the file instead.",
    responseFile: "Response file",
    paste: "Or paste a response",
    add: "Add response",
    expiring: "This request is about to expire, so another device would refuse it.",
    rebuild: "Rebuild and re-export",
    connectMaster: "Connect the master key to rebuild this step.",
    collected: (collected: number, required: number): string =>
      `${collected} of ${required} signing weight collected.`,
    enough: "Enough signatures are collected to continue.",
    continue: "Continue the close",
  },
  recorded: {
    steps: (confirmed: number, count: number): string =>
      `${confirmed} of ${count} ${count === 1 ? "step" : "steps"} confirmed, as recorded in this browser`,
    transactions: (confirmed: number): string =>
      `${n(confirmed, "confirmed transaction", "confirmed transactions")}, as recorded in this browser`,
    interrupted: (progress: string): string =>
      `The page was reloaded while this close was running: ${progress}. Confirmed work stays confirmed on the network, and you can continue below: resuming reads the account again first.`,
    interruptedNothing:
      "The page was reloaded while this close was running. This browser recorded no confirmed step, but a transaction may have been in flight. Resuming reads the account again first, so it shows what actually happened before anything is signed.",
  },
  standing: {
    signer: (weight: number): string => `Signer on this account, weight ${weight}`,
    zeroWeight: "Not a signer on this account: its weight is 0",
    notSigner: "Not a signer on this account",
  },
  operations: {
    convert: (
      amount: string,
      asset: string,
      min: string,
      to: string,
      destination: string
    ): string => `Convert ${amount} ${asset} into at least ${min} ${to}, sent to ${destination}`,
    pay: (amount: string, asset: string, destination: string): string =>
      `Pay ${amount} ${asset} to ${destination}`,
    poolShare: (assetA: string, assetB: string): string => `${assetA}/${assetB} pool share`,
    removeTrustline: (line: string): string => `Remove the ${line} trustline`,
    trustlineLimit: (line: string, limit: string): string =>
      `Set the ${line} trustline limit to ${limit}`,
    withdraw: (amount: string, pool: string, minA: string, minB: string): string =>
      `Withdraw ${amount} shares from liquidity pool ${pool}, receiving at least ${minA} of its first asset and ${minB} of its second`,
    merge: (source: string, destination: string): string =>
      `Merge account ${source} into ${destination}`,
    cancelOffer: (offer: string): string => `Cancel offer ${offer}`,
    changeOffer: (offer: string, amount: string): string =>
      `Change offer ${offer} to sell ${amount}`,
    deleteData: (name: string): string => `Delete data entry "${name}"`,
    setData: (name: string): string => `Set data entry "${name}"`,
    claim: (balance: string): string => `Claim balance ${balance}`,
    sponsored: {
      account: "an account",
      trustline: "a trustline",
      offer: "an offer",
      data_entry: "a data entry",
      signer: "a signer",
    } satisfies Record<SponsoredEntryKind, string>,
    revokeSponsorship: (entry: string, owner: string): string =>
      `Revoke the sponsorship of ${entry} of ${owner}`,
    revokePoolSponsorship: (pool: string, owner: string): string =>
      `Revoke the sponsorship of the share trustline for liquidity pool ${pool} of ${owner}`,
    unrecognized: (type: string): string => `Unrecognized operation (${type})`,
    call: (fn: string, contract: string): string => `Call ${fn} on contract ${contract}`,
    noArguments: (call: string): string => `${call}, with no arguments`,
    arguments: (list: string): string => `arguments ${list}`,
    transfer: (from: string, to: string, amount: string): string =>
      `from ${from} to ${to}, amount ${amount} in the token's smallest unit`,
    approve: (from: string, spender: string, amount: string, ledger: string): string =>
      `from ${from} for spender ${spender}, amount ${amount} in the token's smallest unit, until ledger ${ledger}`,
    removeSigner: (key: string): string => `remove signer ${key}`,
    setSigner: (key: string, weight: number): string => `set signer ${key} to weight ${weight}`,
    masterWeight: (weight: number): string => `set the master key weight to ${weight}`,
    threshold: { low: "low", medium: "medium", high: "high" },
    thresholds: (list: string): string => `set thresholds ${list}`,
    homeDomain: (domain: string): string => `set the home domain to "${domain}"`,
    setFlags: (flags: number): string => `set flags ${flags}`,
    clearFlags: (flags: number): string => `clear flags ${flags}`,
    inflation: (destination: string): string => `set the inflation destination to ${destination}`,
    setOptions: (parts: string): string => `Set options: ${parts}`,
    setNothing: "Set options, changing nothing",
    noTimeLimit: "no time limit",
    window: (from: string, until: string): string => `from ${from} until ${until}`,
    from: (from: string): string => `from ${from}, with no end`,
    until: (until: string): string => `until ${until}`,
  },
};

export type ExecuteCopy = typeof en;

const es: ExecuteCopy = {
  page: {
    leave: "Salir y reanudar más tarde",
    back: "Volver al análisis",
    heading: "Ejecutando el plan",
  },
  leave: {
    title: "¿Salir de este cierre?",
    close: "Hay un cierre en curso. Si sales, se detiene la firma; puedes reanudarlo más tarde.",
    inFlight:
      "Una transacción de este cierre todavía podría ir en camino a la red. Si sales, no se firma nada más, y la página de inicio comprueba su resultado cuando vuelvas.",
    stay: "Quedarme",
    leave: "Salir",
  },
  mergeConfirm: {
    title: "¿Cerrar esta cuenta para siempre?",
    body: "La cuenta que cierras dejará de existir, y su XLM no se podrá enviar de vuelta desde ella.",
    check: "Revisa ambas direcciones y el memo antes de continuar.",
    sendingTo: "Vas a enviar a",
    cancel: "Cancelar",
    confirm: "Cerrar la cuenta y firmar",
    confirmSend: "Cerrar la cuenta y enviar",
  },
  wizard: {
    signerKinds: {
      wallet: "la billetera",
      "secret-key": "la clave secreta",
      "hash-x": "la preimagen hash(x) de",
    },
    alreadySigned: "Este signer ya firmó. Conecta o ingresa otro signer.",
    notStillNeeded: "Esta transacción ya no necesita a este signer. Conecta o ingresa otro signer.",
    notASigner:
      "Esta clave no puede firmar por esta cuenta. Conecta o ingresa un signer (firmante adicional de la cuenta) de esta cuenta.",
    modes: {
      wallet: "Conectar billetera",
      key: "Usar clave secreta (avanzado)",
    },
    working: "Trabajando…",
    moreSignatures: (collected, required) =>
      `Se necesitan más firmas. Peso de firma reunido: ${collected} de ${required}.`,
    noPlan: "No se encontró un plan de ejecución. Vuelve atrás y analiza tu cuenta.",
    signingWith: "Firmando con",
    walletMismatch: (wallet) =>
      `Conectada a ${wallet}, pero no es uno de los signers (firmantes adicionales de la cuenta) conocidos de esta cuenta. Desconéctala y conecta una billetera que pueda firmar por ella.`,
    howToSign: "Cómo firmar",
    keyLoaded: "Clave secreta cargada para esta sesión",
    key: "Clave",
    forgetKey: "Olvidar la clave",
    steps: "Pasos",
    allSteps: "Todos los pasos",
    heading: "Firma y ejecuta el cierre",
    lede: "LumenWipe firma cada transacción en tu navegador y la envía a través de la API. Tu clave nunca sale de este dispositivo.",
    trust:
      "Antes de que firmes cada transacción, tu navegador compara su destino, su memo y lo que hace con cada activo con lo que elegiste, y no la firma si algo no coincide.",
    permanent: "Esta acción es permanente e irreversible.",
    removed: "La cuenta se eliminará del ledger de Stellar y su saldo se enviará a",
    viaRelay:
      " a través de la relay account (cuenta intermedia que reenvía el saldo) del exchange.",
    direct: ".",
    verify: "Verifícalo con cuidado.",
    viewDestination: "Ver el destino en Stellar Expert",
    newTab: "(se abre en una pestaña nueva)",
    preAuthConfirmed: "Tu transacción preautorizada está confirmada en la red:",
    viewIt: "Verla en Stellar Expert",
    addSignature: "Agregar firma",
    failed: "No se pudo completar el cierre.",
    reference: "Referencia:",
    changeSigner: "Cambiar de billetera o de clave",
    retry: "Reintentar",
    safeToRetry:
      "Es seguro reintentar. LumenWipe vuelve a leer tu cuenta primero, así que una transacción confirmada nunca se envía dos veces.",
    multisigWeight: (weight) =>
      `Esta es una cuenta multisig: completar el cierre necesita un peso de firma total de ${weight}. Firma con un signer (firmante adicional de la cuenta) y luego con el siguiente.`,
    multisigRules:
      "Un paso que quita signers antes del merge (fusión que cierra la cuenta y envía su saldo) debe incluir la clave maestra de la cuenta, y una preimagen solo se usa en un paso que quita su propio signer.",
    perTransaction: (count) =>
      count !== null
        ? `Cada transacción necesita ese peso completo por sí sola, así que espera firmar hasta ${count} ${count === 1 ? "vez" : "veces"} con cada signer.`
        : "Cada transacción necesita ese peso completo por sí sola, así que espera firmar una vez por transacción con cada signer.",
    weight: (weight) => `· peso ${weight}`,
    understand:
      "Entiendo que esto cierra la cuenta para siempre y envía su saldo al destino de arriba.",
    execute: "Firmar y ejecutar el cierre",
  },
  sidebar: {
    label: "Pasos del plan",
    status: {
      confirmed: "Confirmado",
      failed: "Falló",
      skipped: "Omitido",
      signing: "Firmando",
      notSigned: "Sin firmar",
      confirming: "Confirmando",
      sentNotConfirmed: "Enviado, sin confirmar",
      waiting: "En espera",
    },
    viewTransaction: (hash) =>
      `Ver la transacción ${hash} en Stellar Expert (se abre en una pestaña nueva)`,
    transactionHash: (hash) => `hash de la transacción ${hash}`,
  },
  preSign: {
    title: "Qué te pide firmar tu billetera",
    destination: "Destino",
    noMerge: "Esta transacción no hace el merge de ninguna cuenta",
    operations: "Operaciones",
    hash: "Hash de la transacción",
    hashNote:
      "Si tu billetera muestra un hash de la transacción, empieza y termina con estos caracteres.",
    guidance: {
      app: "Apruébala en la app de la billetera en tu teléfono. Antes de hacerlo, comprueba ahí que el destino y el número de operaciones coincidan con los de abajo.",
      extension:
        "Apruébala en la extensión del navegador de tu billetera. Antes de hacerlo, comprueba ahí que el destino y el número de operaciones coincidan con los de abajo.",
      window:
        "Tu billetera abre su propia ventana. Antes de aprobar ahí, comprueba que el destino y el número de operaciones coincidan con los de abajo.",
      device:
        "Apruébala en tu Ledger. Antes de hacerlo, comprueba en el dispositivo que el destino y el número de operaciones coincidan con los de abajo. Si en cambio muestra un hash, compáralo: debe empezar y terminar con los caracteres de abajo.",
      any: "Apruébala en tu billetera. Antes de hacerlo, comprueba ahí que el destino y el número de operaciones coincidan con los de abajo.",
    },
  },
  progress: {
    stillWaiting: "Todavía esperando. No cierres esta pestaña.",
    preparing: "Preparando las transacciones…",
    checking: "Consultando la red…",
    actions: {
      verifying: "comprobando que coincide con tus elecciones",
      wallet: "apruébala en tu billetera",
      "wallet-app": "apruébala en la app de tu billetera",
      key: "firmando con tu clave",
      preimage: "firmando con tu preimagen",
      relay: "obteniendo la firma de la relay account",
      sponsor: "solicitando una comisión patrocinada",
      network: "confirmando en Stellar (suele tardar menos de 10 segundos)",
      confirmed: "confirmada",
    },
    transaction: (at, total, atLeast, action) =>
      `Transacción ${at} de ${atLeast ? "al menos " : ""}${total}: ${action}`,
    inProgress: "En curso",
  },
  unconfirmed: {
    hash: "Hash de la transacción:",
    checkAgain: "Volver a comprobar",
  },
  signing: {
    needs: (remaining, collected, required) =>
      `A esta cuenta le falta un peso de firma de ${remaining} antes de poder enviarse (${collected} de ${required} reunido).`,
    weightLabel: "Peso de firma",
    collected: (collected, required) => `Peso de firma reunido: ${collected} de ${required}`,
    signed: "Firmado",
    signedWeight: (weight) => `· firmó, peso ${weight}`,
    needMore: (remaining) => `Falta un peso de ${remaining} de:`,
    signerWeight: (key, weight) => `${key} (peso ${weight})`,
    unsatisfiable: (count, blocked) =>
      `${nEs(count, "signer", "signers")} de esta cuenta ${count === 1 ? "usa" : "usan"} un método de firma con el que LumenWipe todavía no puede contribuir de forma automática${blocked ? ": este cierre no puede completarse hasta que exista soporte manual para ellos." : "."}`,
  },
  hashX: {
    weight: (weight) => `· peso ${weight}`,
    explain:
      'Este es un signer hash(x): su clave es el hash de un valor secreto (una "preimagen"), no una dirección de billetera, así que ninguna billetera conectada ni clave secreta puede firmar por él. Si conoces la preimagen, ingrésala abajo para aportar el peso de este signer.',
    published:
      "Al ingresar la preimagen se publica en el ledger, donde cualquiera puede leerla. Solo se usa en un paso que quita este signer.",
    placeholder: "preimagen codificada en hex",
    apply: "Aplicar la preimagen",
    matches: "La preimagen coincide: se aporta el peso de este signer.",
  },
  preAuth: {
    weight: (weight) => `· peso ${weight}`,
    explain:
      "Este es un signer pre-auth-tx: su clave es el hash de una transacción exacta que autorizaste por adelantado, no una dirección de billetera. Aporta peso solo cuando se envía esa transacción exacta, no al firmar algo ahora. Si ya tienes una transacción que preautorizaste para este cierre, pégala abajo.",
    notVerified:
      "LumenWipe no construyó ni verificó esta transacción como sí lo hace con el resto de las transacciones de este flujo. Eres responsable de haber revisado tú mismo su contenido antes de enviarla aquí.",
    xdrLabel: "XDR de la transacción preautorizada",
    placeholder: "pega el XDR de la transacción preautorizada",
    review: "Revisar la transacción",
    does: "Qué hace esta transacción",
    source: "Cuenta de origen:",
    operations: (count) => `${nEs(count, "operación", "operaciones")}:`,
    operationsLabel: "Operaciones",
    actingAs: (source) => ` (actuando como ${source})`,
    mergeDestination: "Destino del merge:",
    noMerge: "ninguno, esta transacción no hace el merge de ninguna cuenta",
    memo: "Memo:",
    fee: (xlm) => `Comisión: ${xlm} XLM`,
    sequence: (sequence) => `Número de secuencia: ${sequence}`,
    valid: (validity) => `Validez: ${validity}`,
    submitting: "Enviando…",
    submit: "Enviar la transacción preautorizada",
    back: "Atrás",
    confirmed: "Transacción preautorizada confirmada en la red.",
  },
  cosign: {
    title: "Firmar en otro dispositivo",
    fingerprint: "Caracteres para leer en voz alta",
    timeLeft: "Tiempo restante",
    seconds: (seconds) => `${seconds} segundos`,
    tellLead:
      "Envía la solicitud a quien firma y luego léele los caracteres de arriba en voz alta o por otro canal. Dile: abre",
    tellTail: (seconds) =>
      `tú mismo, en un navegador, escribiéndolo. No abras un enlace que te hayan enviado. Escribe la dirección de esta cuenta y luego importa la solicitud. Antes de firmar, escribe los 16 caracteres que te leí. Esta solicitud vence en ${seconds} segundos.`,
    save: "Guardar el archivo de solicitud",
    copy: "Copiar la solicitud",
    copied: "Solicitud copiada.",
    copyFailed: "No se pudo copiar. Guarda el archivo en su lugar.",
    responseFile: "Archivo de respuesta",
    paste: "O pega una respuesta",
    add: "Agregar la respuesta",
    expiring: "Esta solicitud está por vencer, así que otro dispositivo la rechazaría.",
    rebuild: "Reconstruir y volver a exportar",
    connectMaster: "Conecta la clave maestra para reconstruir este paso.",
    collected: (collected, required) => `Peso de firma reunido: ${collected} de ${required}.`,
    enough: "Ya hay firmas suficientes para continuar.",
    continue: "Continuar el cierre",
  },
  recorded: {
    steps: (confirmed, count) =>
      `${confirmed} de ${nEs(count, "paso", "pasos")} confirmados, según lo registrado en este navegador`,
    transactions: (confirmed) =>
      `${nEs(confirmed, "transacción confirmada", "transacciones confirmadas")}, según lo registrado en este navegador`,
    interrupted: (progress) =>
      `La página se recargó mientras este cierre estaba en curso: ${progress}. Lo confirmado sigue confirmado en la red, y puedes continuar abajo: al reanudar se vuelve a leer la cuenta primero.`,
    interruptedNothing:
      "La página se recargó mientras este cierre estaba en curso. Este navegador no registró ningún paso confirmado, pero puede que haya estado en curso una transacción. Al reanudar se vuelve a leer la cuenta primero, así que muestra lo que de verdad pasó antes de que se firme nada.",
  },
  standing: {
    signer: (weight) => `Signer de esta cuenta, peso ${weight}`,
    zeroWeight: "No es signer de esta cuenta: su peso es 0",
    notSigner: "No es signer de esta cuenta",
  },
  operations: {
    convert: (amount, asset, min, to, destination) =>
      `Convertir ${amount} ${asset} en al menos ${min} ${to}, enviados a ${destination}`,
    pay: (amount, asset, destination) => `Pagar ${amount} ${asset} a ${destination}`,
    poolShare: (assetA, assetB) => `participación del pool ${assetA}/${assetB}`,
    removeTrustline: (line) => `Quitar la trustline de ${line}`,
    trustlineLimit: (line, limit) => `Fijar el límite de la trustline de ${line} en ${limit}`,
    withdraw: (amount, pool, minA, minB) =>
      `Retirar ${amount} participaciones del pool de liquidez ${pool}, recibiendo al menos ${minA} de su primer activo y ${minB} del segundo`,
    merge: (source, destination) => `Hacer el merge de la cuenta ${source} en ${destination}`,
    cancelOffer: (offer) => `Cancelar la offer ${offer}`,
    changeOffer: (offer, amount) => `Cambiar la offer ${offer} para vender ${amount}`,
    deleteData: (name) => `Borrar el data entry "${name}"`,
    setData: (name) => `Fijar el data entry "${name}"`,
    claim: (balance) => `Reclamar el saldo ${balance}`,
    sponsored: {
      account: "una cuenta",
      trustline: "una trustline",
      offer: "una offer",
      data_entry: "un data entry",
      signer: "un signer",
    },
    revokeSponsorship: (entry, owner) => `Revocar el patrocinio de ${entry} de ${owner}`,
    revokePoolSponsorship: (pool, owner) =>
      `Revocar el patrocinio de la trustline de participaciones del pool de liquidez ${pool} de ${owner}`,
    unrecognized: (type) => `Operación no reconocida (${type})`,
    call: (fn, contract) => `Llamar a ${fn} en el contrato ${contract}`,
    noArguments: (call) => `${call}, sin argumentos`,
    arguments: (list) => `argumentos ${list}`,
    transfer: (from, to, amount) =>
      `de ${from} a ${to}, monto ${amount} en la unidad mínima del token`,
    approve: (from, spender, amount, ledger) =>
      `de ${from} para el gastador ${spender}, monto ${amount} en la unidad mínima del token, hasta el ledger ${ledger}`,
    removeSigner: (key) => `quitar el signer ${key}`,
    setSigner: (key, weight) => `fijar el signer ${key} con peso ${weight}`,
    masterWeight: (weight) => `fijar el peso de la clave maestra en ${weight}`,
    threshold: { low: "bajo", medium: "medio", high: "alto" },
    thresholds: (list) => `fijar los umbrales ${list}`,
    homeDomain: (domain) => `fijar el dominio principal en "${domain}"`,
    setFlags: (flags) => `activar los flags ${flags}`,
    clearFlags: (flags) => `desactivar los flags ${flags}`,
    inflation: (destination) => `fijar el destino de inflación en ${destination}`,
    setOptions: (parts) => `Opciones: ${parts}`,
    setNothing: "Opciones, sin cambiar nada",
    noTimeLimit: "sin límite de tiempo",
    window: (from, until) => `desde ${from} hasta ${until}`,
    from: (from) => `desde ${from}, sin fecha de fin`,
    until: (until) => `hasta ${until}`,
  },
};

/** The copy of the signing screen and what it renders. */
export const EXECUTE: Record<Locale, ExecuteCopy> = { en, es };
