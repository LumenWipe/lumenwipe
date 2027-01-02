import { count, message } from "./define";

type Asset = { asset: string };
type Amount = { amount: string; asset: string };
type Xlm = { xlm: string };

const plural = (n: number, one: string, other: string): string => (n === 1 ? one : other);

/** Why a plan cannot go ahead as it stands, and the parts those explanations are built from. */
export const BLOCKER_MESSAGES = {
  "blocker.authImmutable": message(
    () =>
      "This account has the AUTH_IMMUTABLE flag set. ACCOUNT_MERGE is permanently disabled " +
      "for AUTH_IMMUTABLE accounts - the flag cannot be cleared once set.",
    () =>
      "Esta cuenta tiene activado el flag AUTH_IMMUTABLE. ACCOUNT_MERGE queda deshabilitado para " +
      "siempre en las cuentas AUTH_IMMUTABLE: el flag no se puede quitar una vez activado."
  ),
  "blocker.sponsorshipUnenumerated": message(
    ({ count: n }: { count: number }) =>
      `This account is sponsoring ${n} entr${plural(n, "y", "ies")} ` +
      `on other accounts. All sponsorships must be revoked before the account can be merged.`,
    ({ count: n }) =>
      `Esta cuenta patrocina ${count(n, "entrada", "entradas")} en otras cuentas. Hay que ` +
      "revocar todos los patrocinios antes de poder hacer el merge de la cuenta."
  ),
  "blocker.sponsorshipUnknown": message(
    () =>
      "What this account sponsors on other accounts could not be read. All sponsorships must be " +
      "revoked before the account can be merged. Retry in a moment.",
    () =>
      "No se pudo leer qué patrocina esta cuenta en otras cuentas. Hay que revocar todos los " +
      "patrocinios antes de poder hacer el merge de la cuenta. Vuelve a intentarlo en un momento."
  ),
  "blocker.sponsorshipClaimableBalance": message(
    ({ count: n }: { count: number }) =>
      `This account sponsors ${plural(n, "a claimable balance", `${n} claimable balances`)}, ` +
      "which cannot be revoked without a cooperating new sponsor. It resolves automatically " +
      `once a claimant claims ${plural(n, "the balance", "them")} - there is no self-service ` +
      "action to take here.",
    ({ count: n }) =>
      `Esta cuenta patrocina ${plural(n, "un saldo reclamable", `${n} saldos reclamables`)}, que ` +
      `no se ${plural(n, "puede", "pueden")} revocar sin un nuevo patrocinador que colabore. Se ` +
      `resuelve solo cuando un reclamante ${plural(n, "reclama el saldo", "los reclama")}: no hay ` +
      "nada que puedas hacer desde aquí."
  ),
  "blocker.sponsoredBalanceUnclaimed": message(
    ({ count: n }: { count: number }) =>
      `This account pays the reserve of ${plural(n, "a claimable balance", `${n} claimable balances`)} ` +
      `that it can claim itself, and it cannot be closed while ${plural(n, "that balance exists", "they exist")}. ` +
      `${plural(n, "It has", "They have")} to be claimed, not left.`,
    ({ count: n }) =>
      `Esta cuenta paga la reserva de ${plural(n, "un saldo reclamable", `${n} saldos reclamables`)} ` +
      `que puede reclamar ella misma, y no se puede cerrar mientras ${plural(n, "ese saldo exista", "existan")}. ` +
      `Hay que ${plural(n, "reclamarlo, no dejarlo", "reclamarlos, no dejarlos")}.`
  ),
  "blocker.sponsoredBalanceNotAuthorized": message(
    ({ count: n }: { count: number }) =>
      `This account pays the reserve of ${plural(n, "a claimable balance", `${n} claimable balances`)} ` +
      `in an asset whose issuer does not authorize its trustline, and it cannot be closed until ` +
      `${plural(n, "that balance is", "they are")} claimed. Only the issuer can make that possible.`,
    ({ count: n }) =>
      `Esta cuenta paga la reserva de ${plural(n, "un saldo reclamable", `${n} saldos reclamables`)} ` +
      `en un activo cuyo emisor no autoriza su trustline, y no se puede cerrar hasta que se ` +
      `${plural(n, "reclame", "reclamen")}. Solo el emisor puede hacerlo posible.`
  ),
  "blocker.sponsoredBalanceLater": message(
    ({ count: n, when }: { count: number; when: string }) =>
      `This account pays the reserve of ${plural(n, "a claimable balance", `${n} claimable balances`)} ` +
      `that it can only claim later, ${plural(n, "", "the last of them ")}from ${when} UTC, and it ` +
      `cannot be closed until ${plural(n, "that balance is", "they are")} claimed.`,
    ({ count: n, when }) =>
      `Esta cuenta paga la reserva de ${plural(n, "un saldo reclamable", `${n} saldos reclamables`)} ` +
      `que solo puede reclamar más adelante, ${plural(n, "", "el último ")}a partir del ${when} UTC, y ` +
      `no se puede cerrar hasta que se ${plural(n, "reclame", "reclamen")}.`
  ),
  "sponsored.account": message(
    () => "an account creation",
    () => "la creación de una cuenta"
  ),
  "sponsored.trustline": message(
    ({ asset }: Asset) => `a trustline for ${asset}`,
    ({ asset }) => `una trustline de ${asset}`
  ),
  "sponsored.poolShare": message(
    ({ pool }: { pool: string }) => `a share trustline for liquidity pool ${pool}…`,
    ({ pool }) => `una trustline de participaciones del pool de liquidez ${pool}…`
  ),
  "sponsored.offer": message(
    ({ offer }: { offer: string }) => `offer ${offer}`,
    ({ offer }) => `la offer ${offer}`
  ),
  "sponsored.dataEntry": message(
    ({ name }: { name: string }) => `data entry "${name}"`,
    ({ name }) => `la data entry "${name}"`
  ),
  "sponsored.signer": message(
    () => "a signer",
    () => "un signer"
  ),
  "sponsored.claimableBalance": message(
    () => "a claimable balance",
    () => "un saldo reclamable"
  ),
  "sponsored.entries": message(
    ({ count: n }: { count: number }) => `${n} entries`,
    ({ count: n }) => `${n} entradas`
  ),
  "blocker.sponsorshipUnaffordable": message(
    ({ entry, owner, xlm }: { entry: string; owner: string } & Xlm) =>
      `Revoking sponsorship of ${entry} on ${owner} would ` +
      `leave that account below its minimum balance - it needs ${xlm} more XLM first.`,
    ({ entry, owner, xlm }) =>
      `Revocar el patrocinio de ${entry} en ${owner} dejaría esa cuenta por debajo de su saldo ` +
      `mínimo: primero necesita ${xlm} XLM más.`
  ),
  "blocker.sponsorshipUnaffordableRest": message(
    ({ count: n, xlm }: { count: number } & Xlm) =>
      `${plural(n, "1 more account", `${n} more accounts`)} would fall below ` +
      `${plural(n, "its", "their")} minimum balance the same way - ` +
      `${plural(n, "it needs", "together they need")} ${xlm} more XLM first.`,
    ({ count: n, xlm }) =>
      `${plural(n, "Otra cuenta quedaría", `Otras ${n} cuentas quedarían`)} igual por debajo de su ` +
      `saldo mínimo: primero ${plural(n, "necesita", "necesitan entre todas")} ${xlm} XLM más.`
  ),
  "blocker.sponsorshipUnverified": message(
    ({ owner }: { owner: string }) =>
      `${owner}, an account this one sponsors entries on, could not be read, so ` +
      "whether those sponsorships can be revoked is unknown. Retry in a moment.",
    ({ owner }) =>
      `No se pudo leer ${owner}, una cuenta en la que esta patrocina entradas, así que no se ` +
      "sabe si esos patrocinios se pueden revocar. Vuelve a intentarlo en un momento."
  ),
  "blocker.sponsorshipsUnverified": message(
    ({ count: n }: { count: number }) =>
      `The ${n} accounts this one sponsors entries on could not be read, so whether those ` +
      "sponsorships can be revoked is unknown. Retry in a moment.",
    ({ count: n }) =>
      `No se pudieron leer las ${n} cuentas en las que esta patrocina entradas, así que no se sabe ` +
      "si esos patrocinios se pueden revocar. Vuelve a intentarlo en un momento."
  ),
  "blocker.subentriesUnenumerated": message(
    () =>
      "This account has entries that could not be enumerated. " +
      "The analysis may be incomplete - do not proceed until the discrepancy is resolved.",
    () =>
      "Esta cuenta tiene entradas que no se pudieron enumerar. Puede que el análisis esté " +
      "incompleto: no sigas hasta que se resuelva la diferencia."
  ),
  "blocker.masterWeightZero": message(
    () =>
      "The master key on this account has weight 0. Removing the account's other signers " +
      "would leave no key able to authorize any further changes to this account, so this " +
      "flow cannot safely proceed.",
    () =>
      "La clave maestra de esta cuenta tiene peso 0. Quitar los demás signers de la cuenta " +
      "dejaría sin ninguna clave capaz de autorizar más cambios en ella, así que este flujo no " +
      "puede seguir de forma segura."
  ),
  "blocker.signerWeightShort": message(
    ({ satisfiable, high }: { satisfiable: number; high: number }) =>
      `This account's signers can contribute at most weight ${satisfiable} toward removing ` +
      `signers or changing thresholds, but that requires weight ${high} (the current ` +
      `high threshold).`,
    ({ satisfiable, high }) =>
      `Los signers de esta cuenta pueden aportar como máximo un peso de ${satisfiable} para ` +
      `quitar signers o cambiar los umbrales, pero eso requiere un peso de ${high} (el umbral ` +
      "high actual)."
  ),
  "blocker.signerWeightUnreachable": message(
    ({ satisfiable, high }: { satisfiable: number; high: number }) =>
      `This account's signers can contribute at most weight ${satisfiable} toward removing ` +
      `signers or changing thresholds, but that requires weight ${high} (the current ` +
      `high threshold). At least one of its signers cannot be authorized through this flow, so this ` +
      `change can never be fully authorized.`,
    ({ satisfiable, high }) =>
      `Los signers de esta cuenta pueden aportar como máximo un peso de ${satisfiable} para ` +
      `quitar signers o cambiar los umbrales, pero eso requiere un peso de ${high} (el umbral ` +
      "high actual). Al menos uno de sus signers no se puede autorizar con este flujo, así que " +
      "este cambio nunca se podrá autorizar por completo."
  ),
  "blocker.trustlineMaintainLiabilities": message(
    ({ amount, asset }: Amount) =>
      `The issuer of ${asset} has limited this trustline to keeping existing offers ` +
      `only. The ${amount} ${asset} balance cannot be sold, sent or removed until ` +
      `the issuer restores full authorization. Ask the issuer, then plan again.`,
    ({ amount, asset }) =>
      `El emisor de ${asset} limitó esta trustline a mantener solo las offers existentes. El ` +
      `saldo de ${amount} ${asset} no se puede vender, enviar ni quitar hasta que el emisor ` +
      "restablezca la autorización completa. Pídeselo al emisor y vuelve a planificar."
  ),
  "blocker.trustlineDeauthorized": message(
    ({ amount, asset }: Amount) =>
      `Trustline for ${asset} has a non-zero balance (${amount}) but is deauthorized ` +
      `by the issuer. The issuer must re-authorize this trustline before it can be ` +
      `converted or removed.`,
    ({ amount, asset }) =>
      `La trustline de ${asset} tiene saldo (${amount}), pero el emisor le quitó la ` +
      "autorización. El emisor tiene que volver a autorizarla antes de poder convertirla o " +
      "quitarla."
  ),
  "blocker.claimForfeited": message(
    ({ amount, asset }: Amount) =>
      `You chose to forfeit ${amount} ${asset}; it will be permanently inaccessible once the account is merged.`,
    ({ amount, asset }) =>
      `Elegiste renunciar a ${amount} ${asset}; quedará inaccesible para siempre cuando se haga el merge de la cuenta.`
  ),
  "claim.timeUnknown": message(
    () => "Whether this balance can be claimed could not be confirmed right now; try again.",
    () => "No se pudo confirmar ahora si este saldo se puede reclamar; vuelve a intentarlo."
  ),
  "claim.expired": message(
    () => "This balance can no longer be claimed by this account.",
    () => "Esta cuenta ya no puede reclamar este saldo."
  ),
  "claim.notYet": message(
    ({ when }: { when: string }) =>
      `This balance becomes claimable from ${when} UTC, so it cannot be claimed in this close.`,
    ({ when }) =>
      `Este saldo se puede reclamar a partir del ${when} UTC, así que no se puede reclamar en este cierre.`
  ),
  "claim.notAuthorized": message(
    ({ asset }: Asset) =>
      `The issuer of ${asset} does not authorize this account's trustline, so this balance cannot ` +
      "be claimed now.",
    ({ asset }) =>
      `El emisor de ${asset} no autoriza la trustline de esta cuenta, así que este saldo no se ` +
      "puede reclamar ahora."
  ),
  "blocker.claimPredicateBlocked": message(
    ({ note, amount, asset }: { note: string } & Amount) =>
      `${note} Closing the account now would make ` +
      `${amount} ${asset} permanently inaccessible.`,
    ({ note, amount, asset }) =>
      `${note} Cerrar la cuenta ahora dejaría ${amount} ${asset} inaccesible para siempre.`
  ),
  "claim.trustlineShortfall": message(
    ({ asset, xlm }: Asset & Xlm) =>
      `Adding a ${asset} trustline needs ${xlm} XLM more than this ` +
      `account has to spare above its reserve.`,
    ({ asset, xlm }) =>
      `Agregar una trustline de ${asset} necesita ${xlm} XLM más de lo que esta cuenta tiene ` +
      "disponible por encima de su reserva."
  ),
  "blocker.claimTrustlineShort": message(
    ({ amount, asset, note }: Amount & { note: string }) =>
      `This account is a claimant for ${amount} ${asset}. ` +
      `${note} Add XLM to claim it, or leave it - ` +
      `it becomes permanently inaccessible once the account is merged.`,
    ({ amount, asset, note }) =>
      `Esta cuenta es reclamante de ${amount} ${asset}. ${note} Agrega XLM para reclamarlo, o ` +
      "déjalo: queda inaccesible para siempre cuando se haga el merge de la cuenta."
  ),
  "blocker.claimNoTrustline": message(
    ({ amount, asset }: Amount) =>
      `This account is a claimant for ${amount} ${asset} but has no authorized trustline ` +
      `for it. Establish a ${asset} trustline and claim the balance manually before proceeding ` +
      `- these funds will be permanently inaccessible once the account is merged.`,
    ({ amount, asset }) =>
      `Esta cuenta es reclamante de ${amount} ${asset}, pero no tiene una trustline autorizada ` +
      `para ese activo. Crea una trustline de ${asset} y reclama el saldo a mano antes de ` +
      "seguir: estos fondos quedarán inaccesibles para siempre cuando se haga el merge de la " +
      "cuenta."
  ),
  "claim.reserveShort": message(
    ({ xlm }: Xlm) =>
      `Adding the trustlines needed to claim these balances takes ${xlm} ` +
      `XLM more than this account has to spare above its reserve, so the claim would fail.`,
    ({ xlm }) =>
      `Agregar las trustlines necesarias para reclamar estos saldos requiere ${xlm} XLM más de ` +
      "lo que esta cuenta tiene disponible por encima de su reserva, así que el reclamo fallaría."
  ),
  "blocker.claimReserveShort": message(
    ({ shortage }: { shortage: string }) => `${shortage} Leave a balance or add XLM first.`,
    ({ shortage }) => `${shortage} Deja algún saldo sin reclamar o agrega XLM primero.`
  ),
  "blocker.tooManyClaimableBalances": message(
    () =>
      "This account holds more claimable balances than a close can read at once, and the ones " +
      "left unclaimed fill that read, so the rest cannot be reached. It cannot be closed safely " +
      "until some of them are claimed.",
    () =>
      "Esta cuenta tiene más saldos reclamables de los que un cierre puede leer a la vez, y los " +
      "que quedan sin reclamar llenan esa lectura, así que el resto no se puede alcanzar. No se " +
      "puede cerrar de forma segura hasta que se reclamen algunos."
  ),
  "blocker.closeFeeShort": message(
    ({ xlm }: Xlm) =>
      `This account needs at least ${xlm} XLM more than it has to ` +
      "spare above its reserve to pay the network fees of the remaining steps, which no sponsor " +
      "can cover. Add that much XLM to the account, then continue the close.",
    ({ xlm }) =>
      `Esta cuenta necesita al menos ${xlm} XLM más de lo que tiene disponible por encima de su ` +
      "reserva para pagar las comisiones de red de los pasos que faltan, y ningún patrocinador " +
      "las puede cubrir. Agrega ese XLM a la cuenta y luego continúa el cierre."
  ),
  "blocker.poolSideUnauthorized": message(
    ({ pair, asset }: { pair: string } & Asset) =>
      `Withdrawing from the ${pair} pool would pay ${asset} into a ` +
      "trustline its issuer has not fully authorized, where it could not be sold, sent or " +
      "removed. Ask the issuer to restore authorization, then plan again.",
    ({ pair, asset }) =>
      `Retirar del pool ${pair} pagaría ${asset} en una trustline que su emisor no autorizó por ` +
      "completo, donde no se podría vender, enviar ni quitar. Pídele al emisor que restablezca " +
      "la autorización y vuelve a planificar."
  ),
  "blocker.poolSideFull": message(
    ({ pair, amount, asset }: { pair: string } & Amount) =>
      `Withdrawing from the ${pair} pool would pay ` +
      `${amount} ${asset}, more than the ${asset} trustline has room for ` +
      "under its limit once its open offers to buy it are counted. Cancel those offers or " +
      "raise the limit, then plan again.",
    ({ pair, amount, asset }) =>
      `Retirar del pool ${pair} pagaría ${amount} ${asset}, más de lo que cabe en la trustline ` +
      `de ${asset} bajo su límite una vez contadas sus offers abiertas para comprarlo. Cancela ` +
      "esas offers o sube el límite y vuelve a planificar."
  ),
  "blocker.poolUnread": message(
    ({ pool }: { pool: string }) =>
      `The liquidity pool ${pool} this account holds shares in ` +
      "could not be read, so its withdrawal cannot be planned. Analyze the account again.",
    ({ pool }) =>
      `No se pudo leer el pool de liquidez ${pool} en el que esta cuenta tiene participaciones, ` +
      "así que no se puede planificar su retiro. Vuelve a analizar la cuenta."
  ),
  "blocker.defiUnavailableSweep": message(
    () =>
      "A direct on-chain check found no open DeFi positions in the protocols LumenWipe " +
      "recognizes, but this account holds trustlines that check cannot rule out. Confirm " +
      "that they are for other assets, not open DeFi positions, before proceeding.",
    () =>
      "Una revisión directa on-chain no encontró posiciones de DeFi abiertas en los protocolos " +
      "que LumenWipe reconoce, pero esta cuenta tiene trustlines que esa revisión no puede " +
      "descartar. Confirma que son de otros activos, no posiciones de DeFi abiertas, antes de " +
      "seguir."
  ),
  "blocker.defiUnavailable": message(
    () =>
      "DeFi position data for this account could not be confirmed. This account may hold " +
      "open DeFi positions that have not been detected - verify manually on an explorer " +
      "before proceeding.",
    () =>
      "No se pudieron confirmar los datos de las posiciones de DeFi de esta cuenta. Puede que " +
      "tenga posiciones de DeFi abiertas que no se detectaron: verifícalo a mano en un " +
      "explorador antes de seguir."
  ),
  "blocker.defiVerifiedSweep": message(
    () =>
      "A direct on-chain check found no open DeFi positions in the protocols LumenWipe " +
      "recognizes, and you confirmed manually that this account's trustlines are for other " +
      "assets, not open DeFi positions.",
    () =>
      "Una revisión directa on-chain no encontró posiciones de DeFi abiertas en los protocolos " +
      "que LumenWipe reconoce, y confirmaste a mano que las trustlines de esta cuenta son de " +
      "otros activos, no posiciones de DeFi abiertas."
  ),
  "blocker.defiVerified": message(
    () =>
      "DeFi position data for this account could not be confirmed, but you confirmed " +
      "manually that its trustlines are for other assets, not open DeFi positions. This " +
      "check only covers protocols LumenWipe recognizes today.",
    () =>
      "No se pudieron confirmar los datos de las posiciones de DeFi de esta cuenta, pero " +
      "confirmaste a mano que sus trustlines son de otros activos, no posiciones de DeFi " +
      "abiertas. Esta revisión solo cubre los protocolos que LumenWipe reconoce hoy."
  ),
  "blocker.defiNoTrustlines": message(
    () =>
      "A direct on-chain check found no open DeFi positions in the protocols LumenWipe " +
      "recognizes, and this account holds no trustlines, which rules out every classic " +
      "liquidity pool position.",
    () =>
      "Una revisión directa on-chain no encontró posiciones de DeFi abiertas en los protocolos " +
      "que LumenWipe reconoce, y esta cuenta no tiene trustlines, lo que descarta cualquier " +
      "posición en un pool de liquidez clásico."
  ),
  "blocker.defiDetectedWithTrustlines": message(
    ({ count: n }: { count: number }) =>
      `A direct on-chain check found ${n} DeFi position${plural(n, "", "s")} (shown below), ` +
      "but this account also holds trustlines that check cannot rule out. Confirm that they are " +
      "for other assets, not open DeFi positions, before proceeding.",
    ({ count: n }) =>
      `Una revisión directa on-chain encontró ${count(n, "posición de DeFi", "posiciones de DeFi")} ` +
      `(${plural(n, "se muestra", "se muestran")} abajo), pero esta cuenta también tiene ` +
      "trustlines que esa revisión no puede descartar. Confirma que son de otros activos, no " +
      "posiciones de DeFi abiertas, antes de seguir."
  ),
  "blocker.defiDetected": message(
    ({ count: n }: { count: number }) =>
      `A direct on-chain check found ${n} DeFi position${plural(n, "", "s")} (shown below).`,
    ({ count: n }) =>
      `Una revisión directa on-chain encontró ${count(n, "posición de DeFi", "posiciones de DeFi")} ` +
      `(${plural(n, "se muestra", "se muestran")} abajo).`
  ),
  "blocker.defiStale": message(
    ({ age, threshold }: { age: number; threshold: number }) =>
      `DeFi position data for this account is ${age} seconds old, ` +
      `older than the ${threshold}-second freshness ` +
      `threshold. Refresh the analysis before proceeding so the plan is built from a ` +
      `current view of this account's positions.`,
    ({ age, threshold }) =>
      `Los datos de las posiciones de DeFi de esta cuenta tienen ${age} segundos, más que el ` +
      `umbral de frescura de ${threshold} segundos. Actualiza el análisis antes de seguir para ` +
      "que el plan se arme con una vista actual de las posiciones de esta cuenta."
  ),
  "blocker.defiUnrecognized": message(
    ({ protocol, reason }: { protocol: string; reason: string }) =>
      `A ${protocol} position for this account could not be safely read ` +
      `(${reason}). This position is not reflected in the plan - verify it ` +
      `manually on an explorer before proceeding.`,
    ({ protocol, reason }) =>
      `No se pudo leer de forma segura una posición de ${protocol} de esta cuenta (${reason}). ` +
      "Esta posición no aparece en el plan: verifícala a mano en un explorador antes de seguir."
  ),
  "blocker.relayMissing": message(
    () =>
      "Closing into an exchange is not available on this network. Choose a wallet you control " +
      "as the destination.",
    () =>
      "Cerrar hacia un exchange no está disponible en esta red. Elige como destino una wallet " +
      "que controles."
  ),
  "blocker.forwardPaused": message(
    () =>
      "Closing into an exchange is paused right now. Choose a wallet you control as the " +
      "destination, or try again later.",
    () =>
      "Cerrar hacia un exchange está en pausa ahora mismo. Elige como destino una wallet que " +
      "controles, o vuelve a intentarlo más tarde."
  ),
  "blocker.exitPaused": message(
    ({ protocol, count: n, contract }: { protocol: string; count: number; contract: string }) =>
      `Exits from ${protocol} are paused right now, so the ${protocol} position${plural(n, "", "s")} ` +
      `in ${contract} cannot be closed, and the account cannot be ` +
      "merged while it stays open. Try again later.",
    ({ protocol, count: n, contract }) =>
      `Las salidas de ${protocol} están en pausa ahora mismo, así que ` +
      `${plural(n, "la posición", "las posiciones")} de ${protocol} en ${contract} no se ` +
      `${plural(n, "puede", "pueden")} cerrar, y no se puede hacer el merge de la cuenta ` +
      `mientras ${plural(n, "siga abierta", "sigan abiertas")}. Vuelve a intentarlo más tarde.`
  ),
  "token.the": message(
    ({ contract }: { contract: string }) => `the ${contract} token`,
    ({ contract }) => `el token ${contract}`
  ),
  "blocker.conversionPaused": message(
    ({ asset }: Asset) =>
      `Converting ${asset} to XLM is paused ` +
      "right now. Send it to another account, leave it on record, or try again later.",
    ({ asset }) =>
      `Convertir ${asset} a XLM está en pausa ahora mismo. Envíalo a otra cuenta, ` +
      "déjalo registrado, o vuelve a intentarlo más tarde."
  ),
  "blocker.feeSponsorshipPaused": message(
    ({ xlm }: Xlm) =>
      `Fee sponsorship is paused right now. This account needs ${xlm} XLM ` +
      "more above its reserve to pay its own network fees. Add that much XLM, or try again later.",
    ({ xlm }) =>
      `El patrocinio de comisiones está en pausa ahora mismo. Esta cuenta necesita ${xlm} XLM ` +
      "más por encima de su reserva para pagar sus propias comisiones de red. Agrega ese XLM, o " +
      "vuelve a intentarlo más tarde."
  ),
  "blocker.issuerSupply": message(
    ({ assets, holders }: { assets: number; holders: number }) =>
      `This account issued ${count(assets, "asset", "assets")} that ` +
      `${plural(assets, "is", "are")} still held in ${count(holders, "trustline", "trustlines")} ` +
      `or other holdings. Merging this account leaves those holders unable to redeem them. ` +
      `Acknowledge this to continue.`,
    ({ assets, holders }) =>
      `Esta cuenta emitió ${count(assets, "activo", "activos")} que todavía ` +
      `${plural(assets, "está", "están")} en ${count(holders, "trustline", "trustlines")} u ` +
      "otras tenencias. Hacer el merge de esta cuenta deja a esos tenedores sin poder " +
      "canjearlos. Confírmalo para continuar."
  ),
  "impact.high": message(
    () => "it delivers much less than the current market price suggests",
    () => "entrega mucho menos de lo que sugiere el precio de mercado actual"
  ),
  "impact.disagreement": message(
    () => "the two best quotes differ by more than 10%",
    () => "las dos mejores cotizaciones difieren en más del 10%"
  ),
  "impact.unknown": message(
    () => "its price impact could not be measured",
    () => "no se pudo medir su impacto en el precio"
  ),
  "blocker.conversionImpact": message(
    ({ asset, reason }: Asset & { reason: string }) =>
      `Converting ${asset} needs your confirmation: ${reason}. ` +
      "Confirm it on the token's card, or choose another option.",
    ({ asset, reason }) =>
      `Convertir ${asset} necesita tu confirmación: ${reason}. Confírmalo en la tarjeta del ` +
      "token, o elige otra opción."
  ),
  "blocker.tokensUnread": message(
    ({ count: n, contracts }: { count: number; contracts: string }) =>
      `The ${plural(n, "balance of the token", "balances of the tokens")} ${contracts} could not ` +
      `be read, and a close built without ${plural(n, "it", "them")} would leave ` +
      `${plural(n, "the token", "the tokens")} at this address. Try again in a moment; if this ` +
      `keeps happening, first move ${plural(n, "it through its own interface", "them through their own interfaces")}.`,
    ({ count: n, contracts }) =>
      `No se pudo leer el saldo ${plural(n, "del token", "de los tokens")} ${contracts}, y un ` +
      `cierre armado sin ${plural(n, "él lo dejaría", "ellos los dejaría")} en esta dirección. ` +
      "Vuelve a intentarlo en un momento; si sigue pasando, mueve antes " +
      `${plural(n, "el token desde su propia interfaz", "los tokens desde sus propias interfaces")}.`
  ),
  "blocker.priceSourceUnavailable": message(
    () =>
      "The price source is unavailable right now, so some assets cannot be priced. Try again in a moment.",
    () =>
      "La fuente de precios no está disponible ahora mismo, así que algunos activos no se pueden valorar. Vuelve a intentarlo en un momento."
  ),
  "blocker.sequenceNext": message(
    () =>
      "This account's sequence number is one ledger ahead of what the network can merge yet. Plan again in a few seconds, once the next ledger closes.",
    () =>
      "El sequence number de esta cuenta va un ledger por delante de lo que la red ya puede aceptar en un merge. Vuelve a planificar en unos segundos, cuando cierre el siguiente ledger."
  ),
  "blocker.sequenceFar": message(
    () =>
      "This account's sequence number is too far ahead for the network to merge it. Retrying does not help: it can be closed only once the network's ledger count catches up.",
    () =>
      "El sequence number de esta cuenta va demasiado adelantado para que la red acepte su merge. Volver a intentarlo no sirve: solo se podrá cerrar cuando el número de ledgers de la red lo alcance."
  ),
  "blocker.destinationIsSource": message(
    () =>
      "The destination is the account being closed. Choose a different account to receive the XLM.",
    () => "El destino es la cuenta que se está cerrando. Elige otra cuenta para recibir el XLM."
  ),
  "blocker.destinationIsRelay": message(
    () =>
      "This address belongs to LumenWipe's exchange relay and cannot be used as a destination. Choose a wallet you control, or the exchange deposit address itself.",
    () =>
      "Esta dirección es de la relay account de exchanges de LumenWipe y no se puede usar como destino. Elige una wallet que controles, o la propia dirección de depósito del exchange."
  ),
  "blocker.destinationIsFeeAccount": message(
    () =>
      "This address belongs to LumenWipe's fee sponsor and cannot be used as a destination. Choose a wallet you control.",
    () =>
      "Esta dirección es del patrocinador de comisiones de LumenWipe y no se puede usar como destino. Elige una wallet que controles."
  ),
  "blocker.destinationMissing": message(
    ({ network }: { network: string }) =>
      `The destination account does not exist on ${network}. A close never creates it: fund the destination first, or choose a different account.`,
    ({ network }) =>
      `La cuenta de destino no existe en ${network}. Un cierre nunca la crea: fondea primero el destino, o elige otra cuenta.`
  ),
  "transfer.lacksTrustline": message(
    ({ asset }: Asset) =>
      `The account chosen for ${asset} does not hold a ${asset} trustline, so it cannot receive it. Add the trustline from that account and retry, or convert ${asset} to XLM or return it to its issuer.`,
    ({ asset }) =>
      `La cuenta elegida para ${asset} no tiene una trustline de ${asset}, así que no puede recibirlo. Agrega la trustline desde esa cuenta y vuelve a intentarlo, o convierte ${asset} a XLM o devuélvelo a su emisor.`
  ),
  "transfer.notFullyAuthorized": message(
    ({ asset }: Asset) =>
      `The account chosen for ${asset} holds a ${asset} trustline that its issuer has not fully authorized, so it cannot receive it. Ask the issuer to authorize that account, choose a different account, or convert ${asset} to XLM.`,
    ({ asset }) =>
      `La cuenta elegida para ${asset} tiene una trustline de ${asset} que su emisor no autorizó por completo, así que no puede recibirlo. Pídele al emisor que autorice esa cuenta, elige otra cuenta, o convierte ${asset} a XLM.`
  ),
  "transfer.notAuthorized": message(
    ({ asset }: Asset) =>
      `The account chosen for ${asset} holds a ${asset} trustline that its issuer has not authorized, so it cannot receive it. Ask the issuer to authorize that account, choose a different account, or convert ${asset} to XLM.`,
    ({ asset }) =>
      `La cuenta elegida para ${asset} tiene una trustline de ${asset} que su emisor no autorizó, así que no puede recibirlo. Pídele al emisor que autorice esa cuenta, elige otra cuenta, o convierte ${asset} a XLM.`
  ),
  "transfer.limitReserved": message(
    ({ amount }: { amount: string }) => `, and open buy offers reserve ${amount} of it`,
    ({ amount }) => `, y sus offers de compra abiertas reservan ${amount} de ese límite`
  ),
  "transfer.limit": message(
    ({
      asset,
      amount,
      limit,
      held,
      reserved,
    }: Amount & { limit: string; held: string; reserved: string }) =>
      `The account chosen for ${asset} cannot hold ${amount} more ${asset}: its trustline limit is ${limit}, it already holds ${held}${reserved}. Raise the limit or cancel those offers from that account and retry, or choose a different account.`,
    ({ asset, amount, limit, held, reserved }) =>
      `La cuenta elegida para ${asset} no puede recibir ${amount} ${asset} más: el límite de su trustline es ${limit} y ya tiene ${held}${reserved}. Sube el límite o cancela esas offers desde esa cuenta y vuelve a intentarlo, o elige otra cuenta.`
  ),
  "transfer.memoRequired": message(
    ({ asset }: Asset) =>
      `The account chosen for ${asset} states on the network that every payment to it needs a memo. A transfer in a close cannot carry its own memo, so the payment could not be credited. Send it to a wallet you control instead.`,
    ({ asset }) =>
      `La cuenta elegida para ${asset} indica en la red que todo pago que reciba necesita un memo. Una transferencia dentro de un cierre no puede llevar su propio memo, así que el pago no se podría acreditar. Envíalo mejor a una wallet que controles.`
  ),
  "transfer.token.toSource": message(
    ({ token }: { token: string }) =>
      `The ${token} token balance cannot be sent to the account being closed. Choose a different account, or leave the balance on record.`,
    ({ token }) =>
      `El saldo del token ${token} no se puede enviar a la cuenta que se está cerrando. Elige otra cuenta, o deja el saldo registrado.`
  ),
  "transfer.token.toExchange": message(
    ({ token, exchange }: { token: string; exchange: string }) =>
      `The account chosen for the ${token} token is a deposit address for ${exchange}. A token transfer cannot carry the deposit memo an exchange needs to credit it, so the balance would be lost. Send it to a wallet you control instead.`,
    ({ token, exchange }) =>
      `La cuenta elegida para el token ${token} es una dirección de depósito de ${exchange}. Una transferencia de token no puede llevar el memo de depósito que un exchange necesita para acreditarla, así que el saldo se perdería. Envíalo mejor a una wallet que controles.`
  ),
  "transfer.token.missing": message(
    ({ token, network }: { token: string; network: string }) =>
      `The account chosen for the ${token} token does not exist on ${network}. Fund it first, or choose a different account.`,
    ({ token, network }) =>
      `La cuenta elegida para el token ${token} no existe en ${network}. Fondéala primero, o elige otra cuenta.`
  ),
  "transfer.toSource": message(
    ({ asset }: Asset) =>
      `${asset} cannot be transferred to the account being closed. Choose a different account, convert it to XLM, or return it to its issuer.`,
    ({ asset }) =>
      `${asset} no se puede transferir a la cuenta que se está cerrando. Elige otra cuenta, conviértelo a XLM, o devuélvelo a su emisor.`
  ),
  "transfer.toExchange": message(
    ({ asset, exchange }: Asset & { exchange: string }) =>
      `The account chosen for ${asset} is a deposit address for ${exchange}. A token payment cannot carry the deposit memo an exchange needs to credit it, so the ${asset} would be lost. Send ${asset} to a wallet you control and deposit it from there, or convert it to XLM.`,
    ({ asset, exchange }) =>
      `La cuenta elegida para ${asset} es una dirección de depósito de ${exchange}. Un pago de token no puede llevar el memo de depósito que un exchange necesita para acreditarlo, así que el ${asset} se perdería. Envía ${asset} a una wallet que controles y deposítalo desde ahí, o conviértelo a XLM.`
  ),
  "transfer.missing": message(
    ({ asset, network }: Asset & { network: string }) =>
      `The account chosen for ${asset} does not exist on ${network}. Fund it first, or choose a different account.`,
    ({ asset, network }) =>
      `La cuenta elegida para ${asset} no existe en ${network}. Fondéala primero, o elige otra cuenta.`
  ),
};
