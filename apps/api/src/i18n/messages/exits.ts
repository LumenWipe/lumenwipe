import { message } from "./define";

type Protocol = { protocol: string };
type Contract = { protocol: string; contract: string };
type Step = { kind: string; protocol: string };
type Pool = { pool: string };
type PoolKind = { pool: string; kind: string };
type Amount = { amount: string; pool: string };
type Token = { pool: string; token: string };
type Withdraw = {
  pool: string;
  shares: string;
  minA: string;
  tokenA: string;
  minB: string;
  tokenB: string;
};
type Vault = { vault: string };
type Leavable = { count: number; label: string; contract: string; usdValue: string | null };
type Phase = "plan" | "assess" | "build" | "assemble" | "harden";

const plural = (n: number, one: string, other: string): string => (n === 1 ? one : other);

const MANUAL_EN = "this position needs manual review.";
const MANUAL_ES = "esta posición necesita una revisión manual.";
const RETRY_ES = "Vuelve a ejecutar el análisis";

const PHASE_EN: Record<Phase, string> = {
  plan: "plan",
  assess: "assess the health of",
  build: "build",
  assemble: "assemble",
  harden: "harden",
};
const PHASE_ES: Record<Phase, string> = {
  plan: "planear",
  assess: "evaluar la salud de",
  build: "armar",
  assemble: "ensamblar",
  harden: "reforzar",
};

const leavableEn = ({ count: n, label, contract, usdValue }: Leavable): string =>
  `the ${n === 1 ? "" : `${n} `}${label} position${plural(n, "", "s")} in ${contract} ` +
  `(${usdValue === null ? "value unknown" : `about $${usdValue}`})`;

const leavableEs = ({ count: n, label, contract, usdValue }: Leavable): string =>
  `${n === 1 ? `la posición de ${label}` : `las ${n} posiciones de ${label}`} en ${contract} ` +
  `(${usdValue === null ? "valor desconocido" : `unos $${usdValue}`})`;

const daysEn = (days: number): string => `${days} day${plural(days, "", "s")}`;
const daysEs = (days: number): string => `${days} ${plural(days, "día", "días")}`;

type Where = "pool" | "pair";

const WHERE_ES: Record<Where, string> = { pool: "pool", pair: "par" };

const sharesUnreadable = (where: Where, protocol: string) =>
  message(
    ({ pool }: Pool) =>
      `This account's share balance in ${protocol} ${where} ${pool} is not on the ledger, although the ` +
      "position was detected there. No exit was built so the shares are not left behind; " +
      `retry the analysis, and if it persists withdraw through ${protocol} before continuing.`,
    ({ pool }) =>
      `El saldo de participaciones de esta cuenta en el ${WHERE_ES[where]} ${pool} de ${protocol} no está en ` +
      "el ledger, aunque ahí se detectó la posición. No se armó ninguna salida, para no dejar atrás " +
      "las participaciones; vuelve a ejecutar el análisis y, si sigue igual, retíralas a través de " +
      `${protocol} antes de seguir.`
  );

const tooSmall = (where: Where, protocol: string) =>
  message(
    ({ pool }: Pool) =>
      `This account's shares of ${protocol} ${where} ${pool} are worth less than one base unit of one ` +
      "of its tokens after the slippage margin, so no meaningful minimum can be set. Withdraw " +
      `the liquidity through ${protocol} before continuing.`,
    ({ pool }) =>
      `Las participaciones de esta cuenta en el ${WHERE_ES[where]} ${pool} de ${protocol} valen menos de una ` +
      "unidad base de uno de sus tokens después del margen de slippage, así que no se puede fijar " +
      `un mínimo con sentido. Retira la liquidez a través de ${protocol} antes de seguir.`
  );

const trustlineMissing = (where: Where, protocol: string) =>
  message(
    ({ pool, token }: Token) =>
      `Withdrawing from ${protocol} ${where} ${pool} pays out an asset (token contract ` +
      `${token}) this account has no authorized trustline for, so the ` +
      "withdrawal would fail at the ledger. Add or re-authorize the trustline first, or " +
      `withdraw through ${protocol} before continuing.`,
    ({ pool, token }) =>
      `Retirar del ${WHERE_ES[where]} ${pool} de ${protocol} paga un activo (contrato de token ${token}) ` +
      "para el que esta cuenta no tiene una trustline autorizada, así que el retiro fallaría en el " +
      "ledger. Primero agrega la trustline o vuelve a autorizarla, o retira a través de " +
      `${protocol} antes de seguir.`
  );

const notPool = (protocol: string, noun: string, nounEs: string) =>
  message(
    ({ pool, kind }: PoolKind) =>
      `The ${protocol} contract ${pool} holding this position is registered as a ${kind}, not ` +
      `a ${noun}. No exit was built; ${MANUAL_EN}`,
    ({ pool, kind }) =>
      `El contrato ${pool} de ${protocol} que tiene esta posición está registrado como ${kind}, ` +
      `no como ${nounEs}. No se armó ninguna salida; ${MANUAL_ES}`
  );

const unreadable = (protocol: string, where: Where, noun: string, nounEs: string) =>
  message(
    ({ pool }: Pool) =>
      `The ${protocol} ${where} ${pool} could not be read as a ${noun} right now, so no exit ` +
      "was built. Retry the analysis; if it keeps failing this position needs manual review.",
    ({ pool }) =>
      `No se pudo leer el ${WHERE_ES[where]} ${pool} de ${protocol} como ${nounEs} en este momento, así que ` +
      `no se armó ninguna salida. ${RETRY_ES}; si sigue fallando, ${MANUAL_ES}`
  );

const sharesExceed = (protocol: string) =>
  message(
    ({ pool }: Pool) =>
      `The ${protocol} pool ${pool} reports fewer shares in total than this account holds, so the ` +
      `position cannot be valued. No exit was built; ${MANUAL_EN}`,
    ({ pool }) =>
      `El pool ${pool} de ${protocol} reporta menos participaciones en total de las que tiene esta ` +
      `cuenta, así que no se puede valorar la posición. No se armó ninguna salida; ${MANUAL_ES}`
  );

const withdrawAll = (protocol: string, where: Where) =>
  message(
    ({ pool, shares, minA, tokenA, minB, tokenB }: Withdraw) =>
      `Withdraw all liquidity from ${protocol} ${where} ${pool}: ${shares} LP tokens for at least ` +
      `${minA} of ${tokenA} and ${minB} of ${tokenB}`,
    ({ pool, shares, minA, tokenA, minB, tokenB }) =>
      `Retira toda la liquidez del ${WHERE_ES[where]} ${pool} de ${protocol}: ${shares} tokens LP por al ` +
      `menos ${minA} de ${tokenA} y ${minB} de ${tokenB}`
  );

/** The DeFi exits' text: the runner's and each adapter's blockers, steps and round refusals. */
export const EXIT_MESSAGES = {
  "exit.run.registryExpired": message(
    () =>
      "LumenWipe's record of verified DeFi contract versions is out of date, so no exit was " +
      "built for this position. It needs manual review until the record is refreshed.",
    () =>
      "El registro de LumenWipe de versiones verificadas de contratos de DeFi está desactualizado, " +
      "así que no se armó ninguna salida para esta posición. Necesita una revisión manual hasta " +
      "que se actualice el registro."
  ),
  "exit.run.contractReadFailed": message(
    ({ protocol, contract }: Contract) =>
      `The ${protocol} contract ${contract} could not be read from the network ` +
      "right now, so no exit was built. Retry the analysis.",
    ({ protocol, contract }) =>
      `No se pudo leer el contrato ${contract} de ${protocol} desde la red en este momento, así ` +
      `que no se armó ninguna salida. ${RETRY_ES}.`
  ),
  "exit.run.contractUnresolvable": message(
    ({ protocol, contract }: Contract) =>
      `The ${protocol} contract ${contract} holding this position could not ` +
      "be found on the network, so no exit was built. Verify the position on an explorer " +
      "before proceeding.",
    ({ protocol, contract }) =>
      `No se encontró en la red el contrato ${contract} de ${protocol} que tiene esta posición, ` +
      "así que no se armó ninguna salida. Verifica la posición en un explorador antes de seguir."
  ),
  "exit.run.unknownVersion": message(
    ({ protocol, contract }: Contract) =>
      `The ${protocol} contract ${contract} is running a code version ` +
      "LumenWipe has not verified, so no exit was built. This position needs manual review.",
    ({ protocol, contract }) =>
      `El contrato ${contract} de ${protocol} ejecuta una versión de código que LumenWipe no ha ` +
      "verificado, así que no se armó ninguna salida. Esta posición necesita una revisión manual."
  ),
  "exit.run.protocolMismatch": message(
    ({ contract, protocol, registered }: Contract & { registered: string }) =>
      `The contract ${contract} was detected as a ${protocol} position but its ` +
      `code is registered as ${registered}. No exit was built; ${MANUAL_EN}`,
    ({ contract, protocol, registered }) =>
      `El contrato ${contract} se detectó como una posición de ${protocol}, pero su código está ` +
      `registrado como ${registered}. No se armó ninguna salida; ${MANUAL_ES}`
  ),
  "exit.run.liveReadFailed": message(
    ({ protocol }: Protocol) =>
      `This ${protocol} position's live state could not be read from the network right now, ` +
      "so no exit was built. Retry the analysis.",
    ({ protocol }) =>
      `No se pudo leer desde la red el estado actual de esta posición de ${protocol} en este ` +
      `momento, así que no se armó ninguna salida. ${RETRY_ES}.`
  ),
  "exit.run.adapterError": message(
    ({ phase, protocol }: Protocol & { phase: Phase }) =>
      `LumenWipe could not ${PHASE_EN[phase]} an exit for this ${protocol} position. Nothing was built; ` +
      MANUAL_EN,
    ({ phase, protocol }) =>
      `LumenWipe no pudo ${PHASE_ES[phase]} una salida para esta posición de ${protocol}. No se ` +
      `armó nada; ${MANUAL_ES}`
  ),
  "exit.run.nothingPlanned": message(
    ({ protocol }: Protocol) =>
      `The ${protocol} adapter produced no steps and no explanation for this position. ` +
      `Nothing was built; ${MANUAL_EN}`,
    ({ protocol }) =>
      `El adaptador de ${protocol} no produjo ningún paso ni ninguna explicación para esta ` +
      `posición. No se armó nada; ${MANUAL_ES}`
  ),
  "exit.run.invalidStep": message(
    ({ kind, protocol }: Step) =>
      `The planned ${kind} of this ${protocol} position is malformed. Nothing was built; ` +
      MANUAL_EN,
    ({ kind, protocol }) =>
      `El paso ${kind} planeado para esta posición de ${protocol} está mal formado. No se armó ` +
      `nada; ${MANUAL_ES}`
  ),
  "exit.run.exceedsBalance": message(
    ({ kind, protocol }: Step) =>
      `The planned ${kind} of this ${protocol} position exceeds the balance read from ` +
      "the network just now. Nothing was built; retry the analysis.",
    ({ kind, protocol }) =>
      `El paso ${kind} planeado para esta posición de ${protocol} supera el saldo que se acaba ` +
      "de leer de la red. No se armó nada; vuelve a ejecutar el análisis."
  ),
  "exit.run.missingFloor": message(
    ({ kind, protocol }: Step) =>
      `The planned ${kind} of this ${protocol} position has no positive minimum-received ` +
      "floor, so it could execute at any price. Nothing was built.",
    ({ kind, protocol }) =>
      `El paso ${kind} planeado para esta posición de ${protocol} no tiene un mínimo a recibir ` +
      "positivo, así que podría ejecutarse a cualquier precio. No se armó nada."
  ),
  "exit.run.intentMismatch": message(
    ({ kind, protocol }: Step) =>
      `The ${kind} step for this ${protocol} position describes itself differently from ` +
      "what it would execute. Nothing was built.",
    ({ kind, protocol }) =>
      `El paso ${kind} de esta posición de ${protocol} se describe de forma distinta a lo que ` +
      "ejecutaría. No se armó nada."
  ),
  "exit.run.externalUnreadable": message(
    ({ kind, protocol, provider }: Step & { provider: string }) =>
      `The ${kind} step for this ${protocol} position came back from ${provider} ` +
      "in a form LumenWipe could not read. Nothing was built.",
    ({ kind, protocol, provider }) =>
      `El paso ${kind} de esta posición de ${protocol} volvió de ${provider} en un formato que ` +
      "LumenWipe no pudo leer. No se armó nada."
  ),
  "exit.run.notInvocation": message(
    ({ kind, protocol }: Step) =>
      `The ${kind} step for this ${protocol} position did not build as a contract ` +
      "invocation. Nothing was built.",
    ({ kind, protocol }) =>
      `El paso ${kind} de esta posición de ${protocol} no se armó como una invocación de ` +
      "contrato. No se armó nada."
  ),
  "exit.run.opSourceMismatch": message(
    ({ kind, protocol }: Step) =>
      `The ${kind} step for this ${protocol} position would act for a different account ` +
      "than the one being closed. Nothing was built.",
    ({ kind, protocol }) =>
      `El paso ${kind} de esta posición de ${protocol} actuaría por una cuenta distinta de la ` +
      "que se está cerrando. No se armó nada."
  ),
  "exit.run.simulationUnreachable": message(
    ({ kind, protocol }: Step) =>
      `Simulating the ${kind} of this ${protocol} position could not reach the network. ` +
      "Nothing was built; retry the analysis.",
    ({ kind, protocol }) =>
      `La simulación del paso ${kind} de esta posición de ${protocol} no pudo llegar a la red. ` +
      "No se armó nada; vuelve a ejecutar el análisis."
  ),
  "exit.run.simulationFailed": message(
    ({ kind, protocol }: Step) =>
      `Simulating the ${kind} of this ${protocol} position failed on the network, so ` +
      "nothing was built. The position may have changed; retry the analysis, and if it keeps " +
      "failing it needs manual review.",
    ({ kind, protocol }) =>
      `La simulación del paso ${kind} de esta posición de ${protocol} falló en la red, así que ` +
      "no se armó nada. Puede que la posición haya cambiado; vuelve a ejecutar el análisis y, si " +
      "sigue fallando, necesita una revisión manual."
  ),
  "exit.run.needsRestore": message(
    ({ protocol }: Protocol) =>
      `Part of this ${protocol} position's on-chain data has been archived and must be restored ` +
      `before it can be exited. Nothing was built; ${MANUAL_EN}`,
    ({ protocol }) =>
      `Parte de los datos on-chain de esta posición de ${protocol} se archivó y hay que ` +
      `restaurarla antes de poder salir. No se armó nada; ${MANUAL_ES}`
  ),
  "exit.run.otherSigner": message(
    ({ protocol }: Protocol) =>
      `Exiting this ${protocol} position would need authorization from another account, ` +
      `which a close cannot provide. Nothing was built; ${MANUAL_EN}`,
    ({ protocol }) =>
      `Salir de esta posición de ${protocol} necesitaría la autorización de otra cuenta, y un ` +
      `cierre no puede darla. No se armó nada; ${MANUAL_ES}`
  ),
  "exit.run.movesOtherFunds": message(
    ({ protocol }: Protocol) =>
      `Exiting this ${protocol} position could let a contract move other funds of this account. ` +
      "Nothing was built. Do not withdraw it anywhere else either: that could allow the same.",
    ({ protocol }) =>
      `Salir de esta posición de ${protocol} podría dejar que un contrato moviera otros fondos de ` +
      "esta cuenta. No se armó nada. Tampoco la retires en otro sitio: podría permitir lo mismo."
  ),
  "exit.run.feeExcessive": message(
    ({ protocol }: Protocol) =>
      `The network priced this ${protocol} exit far above what an exit normally costs, so ` +
      "nothing was built. Retry the analysis; if it keeps happening the position needs manual review.",
    ({ protocol }) =>
      `La red le puso a esta salida de ${protocol} un precio muy por encima de lo que cuesta ` +
      `normalmente una salida, así que no se armó nada. ${RETRY_ES}; si sigue pasando, la ` +
      "posición necesita una revisión manual."
  ),
  "exit.feeSurge": message(
    ({ max }: { max: string }) =>
      "Soroban network fees are surging above what LumenWipe pays for one transaction " +
      `(${max} stroops), so nothing was built. Retry in a few minutes.`,
    ({ max }) =>
      "Las comisiones de Soroban en la red están subiendo por encima de lo que LumenWipe paga por " +
      `una transacción (${max} stroops), así que no se armó nada. Vuelve a intentarlo en unos ` +
      "minutos."
  ),

  "exit.healthFactor": message(
    ({ health, threshold }: { health: string; threshold: string }) =>
      `This position's health factor (${health}%) is below the ` +
      `${threshold}% liquidation threshold. ` +
      `Withdrawing collateral before repaying debt would push it toward liquidation.`,
    ({ health, threshold }) =>
      `El health factor de esta posición (${health}%) está por debajo del umbral de liquidación ` +
      `de ${threshold}%. Retirar el colateral antes de pagar la deuda la acercaría a la ` +
      "liquidación."
  ),
  "exit.withdrawBeforeRepay": message(
    () =>
      "This position has outstanding debt. Collateral cannot be withdrawn before the debt " +
      "is repaid.",
    () =>
      "Esta posición tiene deuda pendiente. No se puede retirar el colateral antes de pagar la " +
      "deuda."
  ),
  "exit.backstop.notQueued": message(
    () =>
      "This backstop share has not been queued for withdrawal. Blend's backstop requires " +
      "queuing (Q4W) before a withdrawal can execute - it cannot be withdrawn immediately.",
    () =>
      "Esta participación del backstop no se puso en cola para retiro. El backstop de Blend " +
      "exige ponerla en cola (Q4W) antes de que un retiro se pueda ejecutar: no se puede retirar " +
      "de inmediato."
  ),
  "exit.backstop.unreadable": message(
    () =>
      "This backstop share's withdrawal queue could not be read, so its cooldown cannot be " +
      "confirmed. It cannot be withdrawn in this close.",
    () =>
      "No se pudo leer la cola de retiro de esta participación del backstop, así que no se puede " +
      "confirmar su periodo de espera. No se puede retirar en este cierre."
  ),
  "exit.backstop.coolingDown": message(
    ({ remaining }: { remaining: number }) =>
      `This backstop share's withdrawal was queued but is still cooling down - ` +
      `${remaining} second(s) remain before it can execute.`,
    ({ remaining }) =>
      "El retiro de esta participación del backstop está en cola, pero sigue en su periodo de " +
      `espera: faltan ${remaining} ${plural(remaining, "segundo", "segundos")} para que se pueda ` +
      "ejecutar."
  ),

  "exit.blend.notPool": notPool("Blend", "lending pool", "un pool de préstamos"),
  "exit.blend.versionUnsupported": message(
    ({ version }: { version: string }) =>
      `This Blend pool is registered as version "${version}", which LumenWipe has no client ` +
      `for. No exit was built; ${MANUAL_EN}`,
    ({ version }) =>
      `Este pool de Blend está registrado como versión "${version}", para la que LumenWipe no ` +
      `tiene cliente. No se armó ninguna salida; ${MANUAL_ES}`
  ),
  "exit.blend.unreadable": message(
    ({ pool, version }: { pool: string; version: string }) =>
      `The Blend pool ${pool} could not be read as a ${version} pool - its data, prices, ` +
      "backstop, or registry entry may be wrong. No exit was built; this position needs " +
      "manual review.",
    ({ pool, version }) =>
      `No se pudo leer el pool ${pool} de Blend como un pool ${version}: sus datos, sus precios, ` +
      `su backstop o su entrada en el registro pueden estar mal. No se armó ninguna salida; ${MANUAL_ES}`
  ),
  "exit.blend.emissionsTrustlineMissing": message(
    ({ amount, pool }: Amount) =>
      `This account has ${amount} base units of BLND emissions accrued in Blend pool ${pool} ` +
      "but no authorized BLND trustline to receive them. Add the trustline first, or claim " +
      "through Blend before continuing.",
    ({ amount, pool }) =>
      `Esta cuenta acumuló ${amount} unidades base de emisiones de BLND en el pool ${pool} de ` +
      "Blend, pero no tiene una trustline de BLND autorizada para recibirlas. Primero agrega la " +
      "trustline, o reclámalas a través de Blend antes de seguir."
  ),
  "exit.blend.claim": message(
    ({ amount, pool }: Amount) =>
      `Claim ${amount} base units of BLND emissions from Blend pool ${pool}`,
    ({ amount, pool }) =>
      `Reclama ${amount} unidades base de emisiones de BLND del pool ${pool} de Blend`
  ),
  "exit.blend.repayBalanceUnknown": message(
    ({ asset }: { asset: string }) =>
      `Repaying this Blend debt spends ${asset}, and LumenWipe could not determine how much ` +
      `of it the account holds. No exit was built; ${MANUAL_EN}`,
    ({ asset }) =>
      `Pagar esta deuda de Blend gasta ${asset}, y LumenWipe no pudo determinar cuánto tiene la ` +
      `cuenta. No se armó ninguna salida; ${MANUAL_ES}`
  ),
  "exit.blend.repayAssetMissing": message(
    ({
      ask,
      asset,
      holding,
      shortfall,
    }: {
      ask: string;
      asset: string;
      holding: string;
      shortfall: string;
    }) =>
      `Repaying this Blend debt in full needs ${ask} base units of ${asset} (the debt plus a ` +
      `small margin for interest accrued before it lands) and the account holds ${holding} - ` +
      `${shortfall} short. Acquire the asset first; the pool refunds any excess.`,
    ({ ask, asset, holding, shortfall }) =>
      `Pagar toda esta deuda de Blend necesita ${ask} unidades base de ${asset} (la deuda más un ` +
      "pequeño margen por el interés que se acumule antes de que llegue el pago) y la cuenta " +
      `tiene ${holding}: faltan ${shortfall}. Primero consigue el activo; el pool devuelve lo que ` +
      "sobre."
  ),
  "exit.blend.repay": message(
    ({ asset, pool }: { asset: string; pool: string }) =>
      `Repay the ${asset} debt in Blend pool ${pool}`,
    ({ asset, pool }) => `Paga la deuda de ${asset} en el pool ${pool} de Blend`
  ),
  "exit.blend.backstopNotQueued": message(
    ({ shares, pool, days }: { shares: string; pool: string; days: number }) =>
      `This account has ${shares} backstop shares deposited for Blend pool ${pool} ` +
      "that are not queued for withdrawal. Blend's backstop pays out only after a " +
      `${daysEn(days)} queue: queue the withdrawal through Blend, then come back once ` +
      "it unlocks. Closing now would forfeit the deposit.",
    ({ shares, pool, days }) =>
      `Esta cuenta tiene ${shares} participaciones del backstop depositadas para el pool ${pool} ` +
      "de Blend que no están en cola para retiro. El backstop de Blend solo paga después de una " +
      `cola de ${daysEs(days)}: pon el retiro en cola a través de Blend y vuelve cuando se ` +
      "libere. Cerrar ahora haría perder el depósito."
  ),
  "exit.blend.backstopCoolingDown": message(
    ({ amount, pool, days }: Amount & { days: number }) =>
      `This account has ${amount} backstop shares queued for withdrawal from Blend pool ` +
      `${pool}, still cooling down: the last of them unlocks in ${daysEn(days)}. ` +
      "Closing now would forfeit them; come back once the queue clears.",
    ({ amount, pool, days }) =>
      `Esta cuenta tiene ${amount} participaciones del backstop en cola para retiro del pool ` +
      `${pool} de Blend, todavía en su periodo de espera: las últimas se liberan en ` +
      `${daysEs(days)}. Cerrar ahora haría perderlas; vuelve cuando la cola se vacíe.`
  ),
  "exit.blend.backstopWithdraw": message(
    ({ amount, pool }: Amount) =>
      `Withdraw ${amount} unlocked backstop shares queued for Blend pool ${pool}`,
    ({ amount, pool }) =>
      `Retira ${amount} participaciones del backstop ya liberadas en cola para el pool ${pool} ` +
      "de Blend"
  ),
  "exit.blend.backstopUnconvertible": message(
    ({ amount, pool }: Amount) =>
      `This account has ${amount} backstop shares for Blend pool ${pool} ready to ` +
      "withdraw, but they pay out in the backstop's LP token, which LumenWipe cannot yet " +
      "convert or carry to the destination. Withdraw them through Blend and redeem the LP " +
      "token before continuing; closing now would forfeit them.",
    ({ amount, pool }) =>
      `Esta cuenta tiene ${amount} participaciones del backstop para el pool ${pool} de Blend ` +
      "listas para retirar, pero se pagan en el token LP del backstop, que LumenWipe todavía no " +
      "puede convertir ni llevar al destino. Retíralas a través de Blend y canjea el token LP " +
      "antes de seguir; cerrar ahora haría perderlas."
  ),
  "exit.blend.backstopEmissions": message(
    ({ amount, pool }: Amount) =>
      `This account has ${amount} base units of BLND emissions accrued to its ` +
      `backstop deposit for Blend pool ${pool}. LumenWipe does not claim backstop emissions ` +
      "(Blend re-deposits them as backstop shares); claim them through Blend before " +
      "continuing, or closing now would forfeit them.",
    ({ amount, pool }) =>
      `Esta cuenta acumuló ${amount} unidades base de emisiones de BLND en su depósito del ` +
      `backstop para el pool ${pool} de Blend. LumenWipe no reclama las emisiones del backstop ` +
      "(Blend las vuelve a depositar como participaciones del backstop); reclámalas a través de " +
      "Blend antes de seguir, o cerrar ahora haría perderlas."
  ),
  "exit.blend.withdrawCollateral": message(
    ({ asset, pool }: { asset: string; pool: string }) =>
      `Withdraw the ${asset} collateral from Blend pool ${pool}`,
    ({ asset, pool }) => `Retira el colateral de ${asset} del pool ${pool} de Blend`
  ),
  "exit.blend.withdrawSupply": message(
    ({ asset, pool }: { asset: string; pool: string }) =>
      `Withdraw the ${asset} supply from Blend pool ${pool}`,
    ({ asset, pool }) => `Retira el depósito de ${asset} del pool ${pool} de Blend`
  ),
  "exit.blend.gone": message(
    ({ pool }: Pool) =>
      `The Blend position detected in pool ${pool} no longer shows any balance on the network. ` +
      "Re-run the analysis; if it persists, this position needs manual review.",
    ({ pool }) =>
      `La posición de Blend detectada en el pool ${pool} ya no muestra saldo en la red. ` +
      `${RETRY_ES}; si sigue igual, ${MANUAL_ES}`
  ),

  "exit.aquarius.notPool": notPool("Aquarius", "liquidity pool", "un pool de liquidez"),
  "exit.aquarius.poolTypeUnsupported": message(
    ({ pool, version }: { pool: string; version: string }) =>
      `The Aquarius pool ${pool} is a ${version} pool. LumenWipe exits share-based pools ` +
      "(constant-product and stableswap) only; withdraw this position and claim its AQUA " +
      "rewards through Aquarius before continuing.",
    ({ pool, version }) =>
      `El pool ${pool} de Aquarius es un pool ${version}. LumenWipe solo sale de pools basados ` +
      "en participaciones (constant-product y stableswap); retira esta posición y reclama sus " +
      "recompensas de AQUA a través de Aquarius antes de seguir."
  ),
  "exit.aquarius.sharesUnreadable": sharesUnreadable("pool", "Aquarius"),
  "exit.aquarius.rewardsUnreadable": message(
    ({ pool }: Pool) =>
      `The AQUA rewards accrued to this account's position in Aquarius pool ${pool} could not be ` +
      "read from the network right now, so no exit was built - a merge would lose them. Retry " +
      "the analysis.",
    ({ pool }) =>
      `No se pudieron leer desde la red las recompensas de AQUA acumuladas por la posición de ` +
      `esta cuenta en el pool ${pool} de Aquarius, así que no se armó ninguna salida: un merge ` +
      `las haría perder. ${RETRY_ES}.`
  ),
  "exit.aquarius.unreadable": unreadable("Aquarius", "pool", "liquidity pool", "pool de liquidez"),
  "exit.aquarius.gone": message(
    ({ pool }: Pool) =>
      `This account no longer holds shares of Aquarius pool ${pool} and has no rewards left to ` +
      "claim; the position was already withdrawn.",
    ({ pool }) =>
      `Esta cuenta ya no tiene participaciones del pool ${pool} de Aquarius ni recompensas por ` +
      "reclamar; la posición ya se retiró."
  ),
  "exit.aquarius.sharesExceedTotal": sharesExceed("Aquarius"),
  "exit.aquarius.claimPaused": message(
    ({ amount, pool }: Amount) =>
      `This account has ${amount} base units of AQUA accrued in Aquarius pool ${pool}, and ` +
      "the pool's administrator has paused claiming. Closing now would lose them; wait for " +
      "claiming to resume, or withdraw through Aquarius and accept the loss before continuing.",
    ({ amount, pool }) =>
      `Esta cuenta acumuló ${amount} unidades base de AQUA en el pool ${pool} de Aquarius, y el ` +
      "administrador del pool pausó los reclamos. Cerrar ahora las haría perder; espera a que " +
      "se reanuden los reclamos, o retira a través de Aquarius y acepta la pérdida antes de seguir."
  ),
  "exit.aquarius.rewardTrustlineMissing": message(
    ({ amount, pool }: Amount) =>
      `This account has ${amount} base units of AQUA accrued in Aquarius pool ${pool} but no ` +
      "authorized AQUA trustline to receive them. Add the trustline first, or claim through " +
      "Aquarius before continuing.",
    ({ amount, pool }) =>
      `Esta cuenta acumuló ${amount} unidades base de AQUA en el pool ${pool} de Aquarius, pero ` +
      "no tiene una trustline de AQUA autorizada para recibirlas. Primero agrega la trustline, o " +
      "reclámalas a través de Aquarius antes de seguir."
  ),
  "exit.aquarius.claim": message(
    ({ amount, pool }: Amount) =>
      `Claim ${amount} base units of AQUA rewards from Aquarius pool ${pool}`,
    ({ amount, pool }) =>
      `Reclama ${amount} unidades base de recompensas de AQUA del pool ${pool} de Aquarius`
  ),
  "exit.aquarius.noShares": message(
    ({ pool }: Pool) =>
      `The Aquarius pool ${pool} reports no shares at all, so this account's shares cannot be ` +
      `valued. No exit was built; ${MANUAL_EN}`,
    ({ pool }) =>
      `El pool ${pool} de Aquarius no reporta ninguna participación, así que no se pueden ` +
      `valorar las participaciones de esta cuenta. No se armó ninguna salida; ${MANUAL_ES}`
  ),
  "exit.aquarius.tooSmall": tooSmall("pool", "Aquarius"),
  "exit.aquarius.trustlineMissing": trustlineMissing("pool", "Aquarius"),
  "exit.aquarius.withdraw": message(
    ({
      pool,
      shares,
      floors,
    }: {
      pool: string;
      shares: string;
      floors: { amount: string; token: string }[];
    }) =>
      `Withdraw all liquidity from Aquarius pool ${pool}: ${shares} LP tokens for at least ` +
      floors.map((f) => `${f.amount} of ${f.token}`).join(" and "),
    ({ pool, shares, floors }) =>
      `Retira toda la liquidez del pool ${pool} de Aquarius: ${shares} tokens LP por al menos ` +
      floors.map((f) => `${f.amount} de ${f.token}`).join(" y ")
  ),

  "exit.phoenix.notPool": notPool("Phoenix", "liquidity pool", "un pool de liquidez"),
  "exit.phoenix.sharesUnreadable": sharesUnreadable("pool", "Phoenix"),
  "exit.phoenix.stakesUnreadable": message(
    ({ pool }: Pool) =>
      `This account's staked position in Phoenix pool ${pool} is not on the ledger, although ` +
      "the stake was detected there. No exit was built so the stake is not left behind; " +
      "retry the analysis, and if it persists unbond through Phoenix before continuing.",
    ({ pool }) =>
      `La posición en stake de esta cuenta en el pool ${pool} de Phoenix no está en el ledger, ` +
      "aunque ahí se detectó el stake. No se armó ninguna salida, para no dejar atrás el stake; " +
      "vuelve a ejecutar el análisis y, si sigue igual, haz el unbond a través de Phoenix antes " +
      "de seguir."
  ),
  "exit.phoenix.noStaking": message(
    ({ pool }: Pool) =>
      `Phoenix pool ${pool} has no staking, so this account cannot hold a stake in it and ` +
      `nothing was unbonded. No exit was built; ${MANUAL_EN}`,
    ({ pool }) =>
      `El pool ${pool} de Phoenix no tiene staking, así que esta cuenta no puede tener un stake ` +
      `en él y no se hizo ningún unbond. No se armó ninguna salida; ${MANUAL_ES}`
  ),
  "exit.phoenix.unreadable": unreadable("Phoenix", "pool", "liquidity pool", "pool de liquidez"),
  "exit.phoenix.gone": message(
    ({ pool }: Pool) =>
      `This account no longer holds shares or stakes in Phoenix pool ${pool}; the position was ` +
      "already withdrawn.",
    ({ pool }) =>
      `Esta cuenta ya no tiene participaciones ni stakes en el pool ${pool} de Phoenix; la ` +
      "posición ya se retiró."
  ),
  "exit.phoenix.sharesExceedTotal": sharesExceed("Phoenix"),
  "exit.phoenix.empty": message(
    ({ pool }: Pool) =>
      `The Phoenix pool ${pool} has nothing left of one or both of its tokens, so withdrawing ` +
      "this position would pay nothing back. No exit was built; this position needs manual " +
      "review.",
    ({ pool }) =>
      `Al pool ${pool} de Phoenix no le queda nada de uno o de sus dos tokens, así que retirar ` +
      `esta posición no devolvería nada. No se armó ninguna salida; ${MANUAL_ES}`
  ),
  "exit.phoenix.stakeTokenMismatch": message(
    ({ pool }: Pool) =>
      `The stake contract of Phoenix pool ${pool} does not pay back this pool's own LP token ` +
      "when unbonding, so its stake cannot be followed by a withdrawal from this pool. No " +
      "exit was built; this position needs manual review through Phoenix.",
    ({ pool }) =>
      `El contrato de stake del pool ${pool} de Phoenix no devuelve el token LP de este mismo ` +
      "pool al hacer el unbond, así que su stake no puede ir seguido de un retiro de este pool. " +
      "No se armó ninguna salida; esta posición necesita una revisión manual a través de Phoenix."
  ),
  "exit.phoenix.unbond": message(
    ({ amount, pool, timestamp }: Amount & { timestamp: string }) =>
      `Unbond ${amount} LP shares staked in Phoenix pool ${pool} ` +
      `(staked at unix time ${timestamp})`,
    ({ amount, pool, timestamp }) =>
      `Haz el unbond de ${amount} participaciones LP en stake en el pool ${pool} de Phoenix ` +
      `(en stake desde el tiempo unix ${timestamp})`
  ),
  "exit.phoenix.delegated": message(
    ({ pool }: Pool) =>
      `Phoenix pool ${pool} has lent part of its reserves out, and what it holds right now is ` +
      "less than this withdrawal would pay. No exit was built; retry once the pool holds " +
      "enough, or withdraw through Phoenix.",
    ({ pool }) =>
      `El pool ${pool} de Phoenix prestó parte de sus reservas, y lo que tiene ahora es menos de ` +
      "lo que pagaría este retiro. No se armó ninguna salida; vuelve a intentarlo cuando el pool " +
      "tenga suficiente, o retira a través de Phoenix."
  ),
  "exit.phoenix.trustlineMissing": trustlineMissing("pool", "Phoenix"),
  "exit.phoenix.tooSmall": tooSmall("pool", "Phoenix"),
  "exit.phoenix.withdraw": withdrawAll("Phoenix", "pool"),

  "exit.soroswap.notPair": notPool("Soroswap", "liquidity pair", "un par de liquidez"),
  "exit.soroswap.noRouter": message(
    ({ network }: { network: string }) =>
      `LumenWipe has no verified Soroswap router on ${network}, so this position cannot be ` +
      "exited here yet. Withdraw the liquidity through Soroswap before continuing.",
    ({ network }) =>
      `LumenWipe no tiene un router de Soroswap verificado en ${network}, así que todavía no ` +
      "puede salir de esta posición aquí. Retira la liquidez a través de Soroswap antes de seguir."
  ),
  "exit.soroswap.foreignFactory": message(
    ({ pool, factory }: { pool: string; factory: string }) =>
      `The Soroswap pair ${pool} was deployed by factory ${factory}, not the ` +
      "one LumenWipe's router works with, so the router could not find it. No exit was built; " +
      "withdraw the liquidity through Soroswap before continuing.",
    ({ pool, factory }) =>
      `El par ${pool} de Soroswap lo desplegó el factory ${factory}, no el que usa el router de ` +
      "LumenWipe, así que el router no pudo encontrarlo. No se armó ninguna salida; retira la " +
      "liquidez a través de Soroswap antes de seguir."
  ),
  "exit.soroswap.sharesUnreadable": sharesUnreadable("pair", "Soroswap"),
  "exit.soroswap.unreadable": unreadable("Soroswap", "pair", "liquidity pair", "par de liquidez"),
  "exit.soroswap.gone": message(
    ({ pool }: Pool) =>
      `This account no longer holds shares of Soroswap pair ${pool}; the position was already ` +
      "withdrawn.",
    ({ pool }) =>
      `Esta cuenta ya no tiene participaciones del par ${pool} de Soroswap; la posición ya se ` +
      "retiró."
  ),
  "exit.soroswap.noLiquidity": message(
    ({ pool }: Pool) =>
      `The Soroswap pair ${pool} reports no liquidity at all, so this account's shares cannot ` +
      `be valued. No exit was built; ${MANUAL_EN}`,
    ({ pool }) =>
      `El par ${pool} de Soroswap no reporta nada de liquidez, así que no se pueden valorar las ` +
      `participaciones de esta cuenta. No se armó ninguna salida; ${MANUAL_ES}`
  ),
  "exit.soroswap.tooSmall": tooSmall("pair", "Soroswap"),
  "exit.soroswap.trustlineMissing": trustlineMissing("pair", "Soroswap"),
  "exit.soroswap.withdraw": withdrawAll("Soroswap", "pair"),

  "exit.fxdao.noRepay": message(
    ({ vault, version }: Vault & { version: string }) =>
      `The FxDAO vault ${vault} runs code (${version}) that has no repay entry ` +
      "point, so its debt cannot be repaid and no exit was built. Manage this vault through " +
      "FxDAO directly, or choose to leave it behind.",
    ({ vault, version }) =>
      `El vault ${vault} de FxDAO ejecuta código (${version}) que no tiene un punto de entrada ` +
      "para pagar, así que su deuda no se puede pagar y no se armó ninguna salida. Gestiona este " +
      "vault directamente en FxDAO, o elige dejarlo atrás."
  ),
  "exit.fxdao.notVault": message(
    ({ vault, kind }: Vault & { kind: string }) =>
      `The FxDAO contract ${vault} holding this position is registered as a ${kind}, ` +
      `not a vault. No exit was built; ${MANUAL_EN}`,
    ({ vault, kind }) =>
      `El contrato ${vault} de FxDAO que tiene esta posición está registrado como ${kind}, no ` +
      `como un vault. No se armó ninguna salida; ${MANUAL_ES}`
  ),
  "exit.fxdao.gone": message(
    ({ vault }: Vault) =>
      `This account no longer holds an open FxDAO vault at ${vault} for this denomination; ` +
      "the position was already closed.",
    ({ vault }) =>
      `Esta cuenta ya no tiene un vault de FxDAO abierto en ${vault} para esta denominación; la ` +
      "posición ya se cerró."
  ),
  "exit.fxdao.unreadable": message(
    ({ vault }: Vault) =>
      `The FxDAO vault ${vault} could not be read as a vault right now - its data, its ` +
      "position in the sorted list, or the protocol's core state may be unavailable. No exit " +
      "was built; retry the analysis, and if it keeps failing this position needs manual review.",
    ({ vault }) =>
      `No se pudo leer el vault ${vault} de FxDAO como un vault en este momento: puede que sus ` +
      "datos, su lugar en la lista ordenada o el estado central del protocolo no estén " +
      "disponibles. No se armó ninguna salida; vuelve a ejecutar el análisis y, si sigue " +
      `fallando, ${MANUAL_ES}`
  ),
  "exit.fxdao.priceUnreadable": message(
    ({ vault }: Vault) =>
      `The current exchange rate for FxDAO vault ${vault}'s denomination could not be read ` +
      "from the oracle right now, so its collateral ratio cannot be confirmed safe to close. " +
      "No exit was built; retry the analysis.",
    ({ vault }) =>
      `No se pudo leer del oráculo el tipo de cambio actual de la denominación del vault ${vault} ` +
      "de FxDAO, así que no se puede confirmar que su ratio de colateral sea seguro para cerrar. " +
      "No se armó ninguna salida; vuelve a ejecutar el análisis."
  ),
  "exit.fxdao.undercollateralized": message(
    ({ vault }: Vault) =>
      `FxDAO vault ${vault} is currently below the protocol's minimum collateral ratio. ` +
      "Closing an already-undercollateralized vault risks it being liquidated before the close " +
      "completes, so no exit was built. Manage this vault directly through FxDAO first, or " +
      "wait for its ratio to recover, then retry.",
    ({ vault }) =>
      `El vault ${vault} de FxDAO está ahora por debajo del ratio de colateral mínimo del ` +
      "protocolo. Cerrar un vault que ya está por debajo del colateral exigido arriesga que lo " +
      "liquiden antes de que termine el cierre, así que no se armó ninguna salida. Primero " +
      "gestiona este vault directamente en FxDAO, o espera a que su ratio se recupere, y vuelve " +
      "a intentarlo."
  ),
  "exit.fxdao.repayBalanceUnknown": message(
    ({ vault, denomination }: Vault & { denomination: string }) =>
      `Repaying FxDAO vault ${vault}'s debt spends ${denomination}, and LumenWipe ` +
      "could not determine how much of it the account holds. No exit was built; this position " +
      "needs manual review.",
    ({ vault, denomination }) =>
      `Pagar la deuda del vault ${vault} de FxDAO gasta ${denomination}, y LumenWipe no pudo ` +
      `determinar cuánto tiene la cuenta. No se armó ninguna salida; ${MANUAL_ES}`
  ),
  "exit.fxdao.repayAssetMissing": message(
    ({
      vault,
      debt,
      denomination,
      holding,
      shortfall,
    }: Vault & { debt: string; denomination: string; holding: string; shortfall: string }) =>
      `Repaying FxDAO vault ${vault}'s debt in full needs ${debt} base units of ` +
      `${denomination} and the account holds ${holding} - ${shortfall} short. Acquire ` +
      "the asset first; a partial repay would leave the vault in an inconsistent state.",
    ({ vault, debt, denomination, holding, shortfall }) =>
      `Pagar toda la deuda del vault ${vault} de FxDAO necesita ${debt} unidades base de ` +
      `${denomination} y la cuenta tiene ${holding}: faltan ${shortfall}. Primero consigue el ` +
      "activo; un pago parcial dejaría el vault en un estado inconsistente."
  ),
  "exit.fxdao.repay": message(
    ({
      debt,
      denomination,
      vault,
      collateral,
    }: Vault & { debt: string; denomination: string; collateral: string }) =>
      `Repay the full ${debt} base units of ${denomination} debt in FxDAO vault ` +
      `${vault}, which also returns its ${collateral} base units of XLM collateral`,
    ({ debt, denomination, vault, collateral }) =>
      `Paga toda la deuda de ${debt} unidades base de ${denomination} en el vault ${vault} de ` +
      `FxDAO, lo que también devuelve sus ${collateral} unidades base de colateral en XLM`
  ),

  "exit.plan.unsupported": message(
    ({ count: n, label, contract }: { count: number; label: string; contract: string }) =>
      `This account holds ${n} ${label} position${plural(n, "", "s")} ` +
      `in ${contract} that LumenWipe cannot exit yet. Close ${plural(n, "it", "them")} and ` +
      `claim any rewards through ${label} before continuing.`,
    ({ count: n, label, contract }) =>
      `Esta cuenta tiene ${n} ${plural(n, "posición", "posiciones")} de ${label} en ${contract} ` +
      `de ${plural(n, "la", "las")} que LumenWipe todavía no puede salir. ` +
      `${plural(n, "Ciérrala", "Ciérralas")} y reclama cualquier recompensa a través de ` +
      `${label} antes de seguir.`
  ),
  "exit.plan.leftBehind": message(
    (target: Leavable) =>
      `You chose to leave ${leavableEn(target)} behind. It stays tied to this address after the merge ` +
      "and is not withdrawn by this close.",
    (target) =>
      `Elegiste dejar atrás ${leavableEs(target)}. ` +
      `${plural(target.count, "Queda ligada", "Quedan ligadas")} a esta dirección después del ` +
      `merge, y este cierre no ${plural(target.count, "la", "las")} retira.`
  ),
  "exit.plan.leavable": message(
    ({ reason, ...target }: Leavable & { reason: string }) =>
      `${reason} The account cannot be merged while ${leavableEn(target)} stays open, unless ` +
      "you choose to leave it behind.",
    ({ reason, ...target }) =>
      `${reason} No se puede hacer el merge de la cuenta mientras ${leavableEs(target)} ` +
      `${plural(target.count, "siga abierta", "sigan abiertas")}, a menos que elijas ` +
      `${plural(target.count, "dejarla", "dejarlas")} atrás.`
  ),
  "exit.plan.title": message(
    ({ label, contract }: { label: string; contract: string }) => `Exit ${label} ${contract}`,
    ({ label, contract }) => `Salir de ${label} ${contract}`
  ),
  "exit.plan.description": message(
    ({ label, contract, count: n }: { label: string; contract: string; count: number }) =>
      `Leave ${label} ${contract}: settle any debt first, then withdraw ${n} position${plural(n, "", "s")}. ` +
      "Each step is its own transaction, simulated against live state before you sign it.",
    ({ label, contract, count: n }) =>
      `Sal de ${label} ${contract}: primero salda cualquier deuda y luego retira ` +
      `${n} ${plural(n, "posición", "posiciones")}. Cada paso es su propia transacción, simulada ` +
      "contra el estado actual antes de que la firmes."
  ),

  "exit.round.unsupported": message(
    ({ protocol }: Protocol) =>
      `This account holds a ${protocol} position LumenWipe cannot exit yet. Close it and claim ` +
      `any rewards through ${protocol} before continuing.`,
    ({ protocol }) =>
      `Esta cuenta tiene una posición de ${protocol} de la que LumenWipe todavía no puede salir. ` +
      `Ciérrala y reclama cualquier recompensa a través de ${protocol} antes de seguir.`
  ),
  "exit.round.fallback": message(
    () => "This DeFi position could not be exited safely.",
    () => "No se pudo salir de esta posición de DeFi de forma segura."
  ),
  "exit.round.leaveEligible": message(
    ({ reason }: { reason: string }) =>
      `${reason} Analyze the account again to choose whether to leave it behind.`,
    ({ reason }) => `${reason} Vuelve a analizar la cuenta para elegir si la dejas atrás.`
  ),
};
