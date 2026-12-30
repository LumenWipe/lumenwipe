import { count, message } from "./define";

type Count = { count: number };
type Name = { name: string };

const plural = (n: number, one: string, other: string): string => (n === 1 ? one : other);

const capitalized = (s: string): string => `${s.charAt(0).toUpperCase()}${s.slice(1)}`;

/** The English article before a memo type: "an id", "a text". */
const memoArticle = (memoType: string): string => (memoType === "id" ? "an id" : `a ${memoType}`);

const ELSEWHERE_EN = "Send it to another account, or leave it on record.";
const ELSEWHERE_ES = "Envíalo a otra cuenta, o déjalo registrado.";
const BALANCE_ELSEWHERE_EN = "Send the balance to another account, or leave it on record.";
const BALANCE_ELSEWHERE_ES = "Envía el saldo a otra cuenta, o déjalo registrado.";
const OWN_INTERFACE_EN = "move the balance through the token's own interface before continuing.";
const OWN_INTERFACE_ES = "mueve el saldo desde la interfaz del propio token antes de seguir.";

/** The text of a close's transactions: their summaries, the refusals that stop a round being
 *  built, and the reads and memo rules the route holds a request to. */
export const TRANSACTION_MESSAGES = {
  "tx.invalidDestination": message(
    () => "A valid destination account (G...) is required.",
    () => "Se necesita una cuenta de destino válida (G...)."
  ),
  "tx.registryExpired": message(
    () =>
      "The exchange deposit-address registry has not been re-verified and is out of date. " +
      "Closing into an exchange on unchecked memo rules can send the funds somewhere that " +
      "cannot credit them, so this is refused until the registry is refreshed.",
    () =>
      "El registro de direcciones de depósito de exchanges no se volvió a verificar y está " +
      "desactualizado. Cerrar hacia un exchange con reglas de memo sin revisar puede enviar los " +
      "fondos a un lugar que no los puede acreditar, así que se rechaza hasta que el registro " +
      "se actualice."
  ),
  "tx.destinationNotAcknowledged": message(
    () =>
      "This destination is not a recognized exchange deposit address. Confirm it is an account " +
      "you control before closing into it: a direct close into an exchange or custodial " +
      "address cannot be credited and the funds are lost.",
    () =>
      "Este destino no es una dirección de depósito de exchange reconocida. Confirma que es una " +
      "cuenta que controlas antes de cerrar hacia ella: un cierre directo a una dirección de un " +
      "exchange o de un custodio no se puede acreditar y los fondos se pierden."
  ),
  "tx.planChanged": message(
    () =>
      "Your account or your answers changed since this plan was prepared. Nothing was " +
      "submitted; the plan will be refreshed so you can review it again.",
    () =>
      "Tu cuenta o tus respuestas cambiaron desde que se preparó este plan. No se envió nada; " +
      "el plan se va a actualizar para que lo revises de nuevo."
  ),
  "tx.needsDecisions": message(
    () => "Resolve every pending decision before requesting transactions.",
    () => "Resuelve todas las decisiones pendientes antes de pedir las transacciones."
  ),
  "tx.failed": message(
    () => "Failed to build the close transactions.",
    () => "No se pudieron armar las transacciones del cierre."
  ),
  "tx.claimAnswerStale": message(
    () =>
      "A claimable balance on this account can no longer be handled the way it was answered, " +
      "because its claim window or its trustline changed. Review the plan again before continuing.",
    () =>
      "Un saldo reclamable de esta cuenta ya no se puede manejar como lo respondiste, porque " +
      "cambió su ventana de reclamo o su trustline. Revisa el plan de nuevo antes de seguir."
  ),
  "tx.trustlineCannotBeLeft": message(
    ({ code }: { code: string }) =>
      `${code} is a classic asset held in a trustline; a trustline with a balance cannot be ` +
      "left behind, or the account cannot be merged. Convert it, send it to another account, " +
      "or return it to its issuer.",
    ({ code }) =>
      `${code} es un activo clásico que está en una trustline; una trustline con saldo no se ` +
      "puede dejar atrás, o no se puede hacer el merge de la cuenta. Conviértelo, envíalo a " +
      "otra cuenta o devuélvelo a su emisor."
  ),
  "tx.classicDrifted": message(
    ({ code, destMin, agreed }: { code: string; destMin: string; agreed: string }) =>
      `The market moved: converting ${code} now delivers at least ${destMin} XLM, ` +
      `below the ${agreed} XLM you agreed to. Review the plan again to ` +
      "accept the new rate.",
    ({ code, destMin, agreed }) =>
      `El mercado se movió: convertir ${code} ahora entrega al menos ${destMin} XLM, menos que ` +
      `los ${agreed} XLM que aceptaste. Revisa el plan de nuevo para aceptar la nueva tasa.`
  ),
  "tx.relayNotConfigured": message(
    () => "The exchange (mediator) flow is not configured on this server.",
    () => "El cierre hacia exchanges no está configurado en este servidor."
  ),
  "tx.forwardBelowFee": message(
    () => "The account balance is too small to cover the network fee for this transfer.",
    () =>
      "El saldo de la cuenta es demasiado pequeño para cubrir la comisión de red de esta transferencia."
  ),
  "tx.routeLost": message(
    () => "A conversion route is no longer available; re-plan and retry.",
    () => "Ya no hay una ruta de conversión disponible; vuelve a planificar y reintenta."
  ),

  "summary.revoke": message(
    ({ count: n }: Count) => `revoke ${n} sponsorship${plural(n, "", "s")}`,
    ({ count: n }) => `revoca ${count(n, "patrocinio", "patrocinios")}`
  ),
  "summary.claim": message(
    ({ count: n }: Count) => `claim ${n} balance${plural(n, "", "s")}`,
    ({ count: n }) => `reclama ${count(n, "saldo", "saldos")}`
  ),
  "summary.convert": message(
    ({ count: n }: Count) => `convert ${n} asset${plural(n, "", "s")} to XLM`,
    ({ count: n }) => `convierte ${count(n, "activo", "activos")} a XLM`
  ),
  "summary.issuer": message(
    ({ count: n }: Count) => `return ${n} asset${plural(n, "", "s")} to the issuer`,
    ({ count: n }) => `devuelve ${count(n, "activo", "activos")} al emisor`
  ),
  "summary.transfer": message(
    ({ named }: { named: string }) => `transfer ${named}`,
    ({ named }) => `transfiere ${named}`
  ),
  "summary.transferItem": message(
    ({ code, destination }: { code: string; destination: string }) => `${code} to ${destination}`,
    ({ code, destination }) => `${code} a ${destination}`
  ),
  "summary.remove": message(
    ({ count: n }: Count) => `remove ${n} trustline${plural(n, "", "s")}`,
    ({ count: n }) => `quita ${count(n, "trustline", "trustlines")}`
  ),
  "summary.merge": message(
    () => "merge the account into the destination",
    () => "haz el merge de la cuenta al destino"
  ),
  "summary.closeAccount": message(
    () => "close the account",
    () => "cierra la cuenta"
  ),
  "summary.join": message(
    ({ head, tail }: { head: string; tail: string }) => `${head}, ${tail}`,
    ({ head, tail }) => `${head}, ${tail}`
  ),
  "summary.sentence": message(
    ({ list }: { list: string }) => `${capitalized(list)}.`,
    ({ list }) => `${capitalized(list)}.`
  ),
  "summary.normalize": message(
    ({ count: n }: Count) =>
      `Remove ${n} other signer${plural(n, "", "s")} and reset the thresholds, ` +
      "so the master key alone signs the rest of the close. This does not close the account.",
    ({ count: n }) =>
      `Quita ${count(n, "signer adicional", "signers adicionales")} y restablece los umbrales, ` +
      "para que la clave maestra sola firme el resto del cierre. Esto no cierra la cuenta."
  ),
  "summary.part": message(
    ({ index, total }: { index: number; total: number }) =>
      `Transaction ${index} of ${total} of the account close.`,
    ({ index, total }) => `Transacción ${index} de ${total} del cierre de la cuenta.`
  ),
  "summary.relayMerge": message(
    () => "Merge the account through the mediator and forward the balance to the destination.",
    () => "Haz el merge de la cuenta a través de la relay account y reenvía el saldo al destino."
  ),
  "summary.tokenSend": message(
    ({ amount, name, destination }: { amount: string; destination: string } & Name) =>
      `Send ${amount} ${name} to ${destination}`,
    ({ amount, name, destination }) => `Envía ${amount} ${name} a ${destination}`
  ),
  "summary.exchange": message(
    ({ amount, name, xlm, provider }: { amount: string; xlm: string; provider: string } & Name) =>
      `Exchange ${amount} ${name} for at least ${xlm} XLM through ${provider}`,
    ({ amount, name, xlm, provider }) =>
      `Cambia ${amount} ${name} por al menos ${xlm} XLM a través de ${provider}`
  ),

  "token.destinationMissing": message(
    ({ name }: Name) => `Transferring the ${name} balance needs the account to send it to.`,
    ({ name }) => `Para transferir el saldo de ${name} hace falta la cuenta a la que enviarlo.`
  ),
  "token.transferUnaccounted": message(
    ({ names }: { names: string }) =>
      `The ${names} token balance ` +
      "could not be re-read, so the transfer you chose cannot be built. Retry the analysis; if " +
      `it persists, ${OWN_INTERFACE_EN}`,
    ({ names }) =>
      `No se pudo volver a leer el saldo del token ${names}, así que no se puede armar la ` +
      `transferencia que elegiste. Vuelve a hacer el análisis; si sigue pasando, ${OWN_INTERFACE_ES}`
  ),
  "token.transferBalanceUnreadable": message(
    ({ name, contract }: { contract: string } & Name) =>
      `The ${name} token (${contract}) would not report this account's balance, ` +
      `so its transfer cannot be built. Retry the analysis; if it persists, ${OWN_INTERFACE_EN}`,
    ({ name, contract }) =>
      `El token ${name} (${contract}) no informó el saldo de esta cuenta, así que no se puede ` +
      `armar su transferencia. Vuelve a hacer el análisis; si sigue pasando, ${OWN_INTERFACE_ES}`
  ),
  "token.balanceTooLarge": message(
    ({ name }: Name) =>
      `The ${name} token reports a balance larger than a transfer can carry; move it through the ` +
      "token's own interface, or leave it on record.",
    ({ name }) =>
      `El token ${name} informa un saldo más grande del que una transferencia puede mover; ` +
      "muévelo desde la interfaz del propio token, o déjalo registrado."
  ),
  "token.needsRestore": message(
    ({ name }: Name) =>
      `The ${name} token's ledger entries are archived and must be restored before its balance ` +
      "can move. Restore them through the token's own interface, then retry.",
    ({ name }) =>
      `Las entradas del ledger del token ${name} están archivadas y hay que restaurarlas antes ` +
      "de que su saldo se pueda mover. Restáuralas desde la interfaz del propio token y " +
      "reintenta."
  ),
  "token.transferRefused": message(
    ({ name, destination }: { destination: string } & Name) =>
      `The network refused a transfer of the ${name} balance to ${destination} ` +
      "when simulated. The token may restrict who can receive it; " +
      "choose another destination or leave the balance on record.",
    ({ name, destination }) =>
      `La red rechazó, al simularla, una transferencia del saldo de ${name} a ${destination}. ` +
      "Puede que el token limite quién puede recibirlo; elige otro destino o deja el saldo " +
      "registrado."
  ),
  "token.transferUnsafe": message(
    ({ name, reason }: { reason: string } & Name) =>
      `The ${name} token's transfer could not be offered for signing: ` +
      `${reason}. Move this balance through the ` +
      "token's own interface, or leave it on record.",
    ({ name, reason }) =>
      `La transferencia del token ${name} no se pudo ofrecer para firmar: ${reason}. Mueve ` +
      "este saldo desde la interfaz del propio token, o déjalo registrado."
  ),

  "conversion.unaccounted": message(
    ({ names }: { names: string }) =>
      `The ${names} token balance could not be re-read, so its ` +
      "conversion cannot be built. Retry the analysis.",
    ({ names }) =>
      `No se pudo volver a leer el saldo del token ${names}, así que no se puede armar su ` +
      "conversión. Vuelve a hacer el análisis."
  ),
  "conversion.noMetadata": message(
    ({ name }: Name) =>
      `The ${name} token does not report its symbol and decimals, so it cannot be exchanged. ` +
      ELSEWHERE_EN,
    ({ name }) =>
      `El token ${name} no informa su símbolo ni sus decimales, así que no se puede cambiar. ` +
      ELSEWHERE_ES
  ),
  "conversion.balanceUnreadable": message(
    ({ name }: Name) =>
      `The ${name} token would not report this account's balance, so its conversion cannot be ` +
      "built. Retry the analysis.",
    ({ name }) =>
      `El token ${name} no informó el saldo de esta cuenta, así que no se puede armar su ` +
      "conversión. Vuelve a hacer el análisis."
  ),
  "conversion.providerUnavailable": message(
    ({ name, provider }: { provider: string } & Name) =>
      `Converting ${name} through ${provider} is not available right now: the contract registry ` +
      `has no verified ${provider} entry for this network. ${ELSEWHERE_EN}`,
    ({ name, provider }) =>
      `Convertir ${name} a través de ${provider} no está disponible ahora: el registro de contratos ` +
      `no tiene una entrada verificada de ${provider} para esta red. ${ELSEWHERE_ES}`
  ),
  "conversion.providerRouteLost": message(
    ({ name, provider }: { provider: string } & Name) =>
      `There is no longer a route through ${provider} to exchange ${name} for XLM. Send it to ` +
      "another account, or leave it on record.",
    ({ name, provider }) =>
      `Ya no hay una ruta a través de ${provider} para cambiar ${name} por XLM. ${ELSEWHERE_ES}`
  ),
  "conversion.drifted": message(
    ({ amount, name, fresh, agreed }: { amount: string; fresh: string; agreed: string } & Name) =>
      `The market moved: exchanging ${amount} ${name} ` +
      `now delivers at least ${fresh} XLM, below the ` +
      `${agreed} XLM you agreed to. Review the plan again to accept the new rate.`,
    ({ amount, name, fresh, agreed }) =>
      `El mercado se movió: cambiar ${amount} ${name} ahora entrega al menos ${fresh} XLM, ` +
      `menos que los ${agreed} XLM que aceptaste. Revisa el plan de nuevo para aceptar la ` +
      "nueva tasa."
  ),
  "conversion.providerBuildFailed": message(
    ({ name, provider }: { provider: string } & Name) =>
      `The swap for ${name} could not be built through ${provider} right now. Retry, send the ` +
      "balance to another account, or leave it on record.",
    ({ name, provider }) =>
      `El swap de ${name} no se pudo armar a través de ${provider} ahora. Reintenta, envía el saldo ` +
      "a otra cuenta, o déjalo registrado."
  ),
  "conversion.unsafe": message(
    ({ name, reason }: { reason: string } & Name) =>
      `The swap for ${name} could not be offered for signing: ` +
      `${reason}. ${BALANCE_ELSEWHERE_EN}`,
    ({ name, reason }) =>
      `El swap de ${name} no se pudo ofrecer para firmar: ${reason}. ${BALANCE_ELSEWHERE_ES}`
  ),
  "conversion.routeLost": message(
    ({ name }: Name) =>
      `There is no longer a route to exchange ${name} for XLM. Send it to another account, or ` +
      "leave it on record.",
    ({ name }) => `Ya no hay una ruta para cambiar ${name} por XLM. ${ELSEWHERE_ES}`
  ),
  "conversion.soroswapUnavailable": message(
    ({ name }: Name) =>
      `Converting ${name} is not available right now: the contract registry has no verified ` +
      `Soroswap entries for this network. ${ELSEWHERE_EN}`,
    ({ name }) =>
      `Convertir ${name} no está disponible ahora: el registro de contratos no tiene entradas ` +
      `verificadas de Soroswap para esta red. ${ELSEWHERE_ES}`
  ),
  "conversion.buildFailed": message(
    ({ name }: Name) =>
      `The swap for ${name} could not be built right now. Retry, send the balance to another ` +
      "account, or leave it on record.",
    ({ name }) =>
      `El swap de ${name} no se pudo armar ahora. Reintenta, envía el saldo a otra cuenta, o ` +
      "déjalo registrado."
  ),

  "memo.requiredByAccount": message(
    () =>
      "This destination account states on the network that every payment to it needs a " +
      "memo. Add the memo it gave you, such as an exchange deposit memo, and retry.",
    () =>
      "Esta cuenta de destino declara en la red que todo pago que recibe necesita un memo. " +
      "Agrega el memo que te dio, como un memo de depósito de un exchange, y reintenta."
  ),
  "memo.requiredByExchange": message(
    () => "This exchange destination requires a deposit memo.",
    () => "Este destino de exchange requiere un memo de depósito."
  ),
  "memo.hashUnsupported": message(
    () => "Hash memos are not supported.",
    () => "Los memos de tipo hash no son compatibles."
  ),
  "memo.idRange": message(
    () => "This destination requires a numeric id memo within the uint64 range.",
    () => "Este destino requiere un memo id numérico dentro del rango de uint64."
  ),
  "memo.idLeadingZero": message(
    () => "An id memo cannot start with 0.",
    () => "Un memo id no puede empezar con 0."
  ),
  "memo.textTooLong": message(
    () => "A text memo must be at most 28 bytes.",
    () => "Un memo de texto puede tener como máximo 28 bytes."
  ),
  "memo.typeForExchange": message(
    ({ memoType }: { memoType: string }) =>
      `This destination requires ${memoArticle(memoType)} memo.`,
    ({ memoType }) => `Este destino requiere un memo de tipo ${memoType}.`
  ),
  "memo.typeRequired": message(
    ({ memoType }: { memoType: string }) =>
      `This destination requires ${memoArticle(memoType)} memo.`,
    ({ memoType }) => `Este destino requiere un memo de tipo ${memoType}.`
  ),
  "memo.textOrId": message(
    () => "This destination needs a text or id memo.",
    () => "Este destino necesita un memo de tipo text o id."
  ),

  "live.readFailed": message(
    ({ what }: { what: string }) =>
      `${what} could not be read from the network. Retry in a moment.`,
    ({ what }) => `No fue posible leer ${what} desde la red. Vuelve a intentarlo en un momento.`
  ),
  "live.balance": message(
    ({ code }: { code: string }) => `The ${code} balance`,
    ({ code }) => `el saldo de ${code}`
  ),
  "live.destinationTrustline": message(
    ({ code, destination }: { code: string; destination: string }) =>
      `The ${code} trustline of ${destination}`,
    ({ code, destination }) => `la trustline de ${code} de ${destination}`
  ),
  "live.claimableBalances": message(
    () => "The claimable balances",
    () => "los saldos reclamables"
  ),
  "live.liquidityPools": message(
    () => "The account's liquidity pools",
    () => "los pools de liquidez de la cuenta"
  ),
  "live.ledgerEntries": message(
    () => "The account's ledger entries",
    () => "las entradas del ledger de la cuenta"
  ),
  "live.memoRequirement": message(
    () => "The destination's memo requirement",
    () => "el requisito de memo del destino"
  ),
  "live.poolShareSponsors": message(
    () => "The sponsors of the pool share trustlines",
    () => "los patrocinadores de las trustlines de participación en pools"
  ),
};
