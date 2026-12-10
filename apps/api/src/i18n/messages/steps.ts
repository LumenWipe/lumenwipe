import { count, message } from "./define";

type Batch = { batch: number; total: number };
type Amount = { amount: string; asset: string };
type To = { destination: string };

const plural = (n: number, one: string, other: string): string => (n === 1 ? one : other);

/** The title and description of every step a plan lists. */
export const STEP_MESSAGES = {
  "step.asset.issuer.title": message(
    ({ asset }: { asset: string }) => `Return ${asset} to issuer`,
    ({ asset }) => `Devolver ${asset} a su emisor`
  ),
  "step.asset.issuer.description": message(
    ({ amount, asset }: Amount) =>
      `Send ${amount} ${asset} back to its issuer. You give up these tokens.`,
    ({ amount, asset }) =>
      `Envía ${amount} ${asset} de vuelta a su emisor. Renuncias a estos tokens.`
  ),
  "step.asset.convert.description": message(
    ({ amount, asset }: Amount) => `Exchange ${amount} ${asset} for XLM via the Stellar DEX.`,
    ({ amount, asset }) => `Cambia ${amount} ${asset} por XLM en el DEX de Stellar.`
  ),
  "step.asset.transfer.description": message(
    ({ amount, asset }: Amount) =>
      `Send ${amount} ${asset} to another account that already holds the trustline.`,
    ({ amount, asset }) => `Envía ${amount} ${asset} a otra cuenta que ya tiene la trustline.`
  ),
  "step.asset.transferTo.description": message(
    ({ amount, asset, destination }: Amount & To) =>
      `Send ${amount} ${asset} to ${destination}, which already holds the trustline.`,
    ({ amount, asset, destination }) =>
      `Envía ${amount} ${asset} a ${destination}, que ya tiene la trustline.`
  ),
  "step.convert.title": message(
    ({ asset }: { asset: string }) => `Convert ${asset} to XLM`,
    ({ asset }) => `Convertir ${asset} a XLM`
  ),
  "step.transfer.title": message(
    ({ asset }: { asset: string }) => `Send ${asset} to another account`,
    ({ asset }) => `Enviar ${asset} a otra cuenta`
  ),
  "step.transferTo.title": message(
    ({ asset, destination }: { asset: string } & To) => `Send ${asset} to ${destination}`,
    ({ asset, destination }) => `Enviar ${asset} a ${destination}`
  ),
  "step.token.baseUnits": message(
    ({ units }: { units: string }) => `${units} base units of`,
    ({ units }) => `${units} unidades base de`
  ),
  "step.token.unnamed": message(
    ({ contract }: { contract: string }) => `token ${contract}`,
    ({ contract }) => `token ${contract}`
  ),
  "step.token.leave.title": message(
    ({ asset }: { asset: string }) => `Leave ${asset} with this address`,
    ({ asset }) => `Dejar ${asset} en esta dirección`
  ),
  "step.token.leave.description": message(
    ({ amount, asset }: Amount) =>
      `${amount} ${asset} stays bound to this account's key after the close. It can only be ` +
      "reached by funding this address again; LumenWipe will not move it.",
    ({ amount, asset }) =>
      `${amount} ${asset} queda ligado a la clave de esta cuenta después del cierre. Solo se ` +
      "puede recuperar si vuelves a fondear esta dirección; LumenWipe no lo moverá."
  ),
  "step.token.convert.description": message(
    ({ amount, asset }: Amount) =>
      `Exchange ${amount} ${asset} for XLM through the Soroswap aggregator.`,
    ({ amount, asset }) => `Cambia ${amount} ${asset} por XLM con el agregador de Soroswap.`
  ),
  "step.token.transfer.description": message(
    ({ amount, asset }: Amount) => `Send ${amount} ${asset}, as the token, to an account you name.`,
    ({ amount, asset }) => `Envía ${amount} ${asset}, como token, a la cuenta que indiques.`
  ),
  "step.token.transferTo.description": message(
    ({ amount, asset, destination }: Amount & To) =>
      `Send ${amount} ${asset}, as the token, to ${destination}.`,
    ({ amount, asset, destination }) => `Envía ${amount} ${asset}, como token, a ${destination}.`
  ),
  "step.close.title": message(
    () => "Close account",
    () => "Cerrar la cuenta"
  ),
  "step.close.description": message(
    () =>
      "Remove signers, data, offers, and trustlines, convert balances to XLM, and merge the account, all in one transaction.",
    () =>
      "Quita los signers, los datos, las offers y las trustlines, convierte los saldos a XLM y haz el merge de la cuenta, todo en una sola transacción."
  ),
  "step.cleanup.title": message(
    () => "Clean up account",
    () => "Limpiar la cuenta"
  ),
  "step.cleanup.description": message(
    () =>
      "Remove signers, data, offers, and trustlines, and convert balances to XLM, in one transaction. The merge to your exchange address follows as a co-signed transfer.",
    () =>
      "Quita los signers, los datos, las offers y las trustlines, y convierte los saldos a XLM, en una sola transacción. El merge a tu dirección del exchange llega después, como una transferencia cofirmada."
  ),
  "step.forward.title": message(
    () => "Merge and forward to exchange",
    () => "Hacer el merge y reenviar al exchange"
  ),
  "step.forward.fusedDescription": message(
    () =>
      "Close this account and forward the full balance to your exchange deposit address in one atomic transaction, routed through a shared intermediary.",
    () =>
      "Cierra esta cuenta y reenvía el saldo completo a tu dirección de depósito del exchange en una sola transacción atómica, a través de una relay account compartida."
  ),
  "step.forward.description": message(
    () =>
      "Close this account and forward the full balance to your exchange deposit address in one atomic transaction, routed through a shared intermediary. You recover essentially all of your XLM; only standard network fees apply.",
    () =>
      "Cierra esta cuenta y reenvía el saldo completo a tu dirección de depósito del exchange en una sola transacción atómica, a través de una relay account compartida. Recuperas prácticamente todo tu XLM; solo se cobran las comisiones normales de la red."
  ),
  "step.merge.title": message(
    () => "Merge account",
    () => "Hacer el merge de la cuenta"
  ),
  "step.merge.description": message(
    () =>
      "Merge this account, transferring the XLM balance to the destination account and removing it from the Stellar ledger.",
    () =>
      "Haz el merge de esta cuenta: su saldo de XLM pasa a la cuenta de destino y la cuenta desaparece del ledger de Stellar."
  ),
  "step.normalize.title": message(
    () => "Remove extra signers",
    () => "Quitar los signers adicionales"
  ),
  "step.normalize.description": message(
    ({ count: n }: { count: number }) =>
      `Remove ${n} additional signer(s) and reset authorization thresholds so this key alone can authorize transactions.`,
    ({ count: n }) =>
      `Quita ${count(n, "signer adicional", "signers adicionales")} y restablece los umbrales de autorización para que esta clave sola pueda autorizar transacciones.`
  ),
  "step.normalize.firstDescription": message(
    ({ count: n }: { count: number }) =>
      `Remove ${n} additional signer(s) and reset authorization thresholds, in a transaction of its own before every other step. It leaves this key as the account's only signer, and it does not close the account: if a later step of the close is refused, the account stays open under this key alone.`,
    ({ count: n }) =>
      `Quita ${count(n, "signer adicional", "signers adicionales")} y restablece los umbrales de autorización, en una transacción propia antes de cualquier otro paso. Deja esta clave como único signer de la cuenta y no la cierra: si se rechaza un paso posterior del cierre, la cuenta sigue abierta solo con esta clave.`
  ),
  "step.addTrustlines.title": message(
    () => "Add trustlines to claim",
    () => "Agregar trustlines para reclamar"
  ),
  "step.addTrustlines.batchTitle": message(
    ({ batch, total }: Batch) => `Add trustlines to claim (batch ${batch}/${total})`,
    ({ batch, total }) => `Agregar trustlines para reclamar (lote ${batch}/${total})`
  ),
  "step.addTrustlines.description": message(
    ({ count: n }: { count: number }) =>
      `Establish ${n} trustline${plural(n, "", "s")} so the following claimable balance${plural(n, "", "s")} can be claimed.`,
    ({ count: n }) =>
      `Agrega ${count(n, "trustline", "trustlines")} para poder reclamar ${plural(n, "el saldo reclamable que sigue", "los saldos reclamables que siguen")}.`
  ),
  "step.claim.title": message(
    () => "Claim claimable balances",
    () => "Reclamar los saldos reclamables"
  ),
  "step.claim.batchTitle": message(
    ({ batch, total }: Batch) => `Claim balances (batch ${batch}/${total})`,
    ({ batch, total }) => `Reclamar los saldos (lote ${batch}/${total})`
  ),
  "step.claim.description": message(
    ({ count: n, xlm, tokens }: { count: number; xlm: number; tokens: number }) => {
      const detail =
        xlm > 0 && tokens > 0
          ? ` (${xlm} XLM, ${tokens} token${plural(tokens, "", "s")})`
          : tokens > 0
            ? ` (${tokens} token${plural(tokens, "", "s")})`
            : "";
      return `Claim ${n} claimable balance${plural(n, "", "s")}${detail} and add the proceeds to this account.`;
    },
    ({ count: n, xlm, tokens }) => {
      const detail =
        xlm > 0 && tokens > 0
          ? ` (${xlm} XLM, ${count(tokens, "token", "tokens")})`
          : tokens > 0
            ? ` (${count(tokens, "token", "tokens")})`
            : "";
      return `Reclama ${count(n, "saldo reclamable", "saldos reclamables")}${detail} y suma lo recibido a esta cuenta.`;
    }
  ),
  "step.revoke.title": message(
    () => "Revoke sponsorships",
    () => "Revocar los patrocinios"
  ),
  "step.revoke.batchTitle": message(
    ({ batch, total }: Batch) => `Revoke sponsorships (batch ${batch}/${total})`,
    ({ batch, total }) => `Revocar los patrocinios (lote ${batch}/${total})`
  ),
  "step.revoke.description": message(
    ({ count: n }: { count: number }) =>
      `Transfer reserve responsibility for ${n} sponsored entr${plural(n, "y", "ies")} back to their own accounts.`,
    ({ count: n }) =>
      `Devuelve a sus propias cuentas la reserva de ${count(n, "entrada patrocinada", "entradas patrocinadas")}.`
  ),
  "step.data.title": message(
    () => "Remove data entries",
    () => "Quitar las data entries"
  ),
  "step.data.batchTitle": message(
    ({ batch, total }: Batch) => `Remove data entries (batch ${batch}/${total})`,
    ({ batch, total }) => `Quitar las data entries (lote ${batch}/${total})`
  ),
  "step.data.description": message(
    ({ count: n }: { count: number }) =>
      `Clear ${n} data entr${plural(n, "y", "ies")} stored on this account.`,
    ({ count: n }) => `Borra ${count(n, "data entry", "data entries")} de esta cuenta.`
  ),
  "step.offers.title": message(
    () => "Cancel open DEX offers",
    () => "Cancelar las offers abiertas en el DEX"
  ),
  "step.offers.batchTitle": message(
    ({ batch, total }: Batch) => `Cancel DEX offers (batch ${batch}/${total})`,
    ({ batch, total }) => `Cancelar las offers del DEX (lote ${batch}/${total})`
  ),
  "step.offers.description": message(
    ({ count: n }: { count: number }) =>
      `Cancel ${n} open offer${plural(n, "", "s")} on the Stellar DEX.`,
    ({ count: n }) =>
      `Cancela ${count(n, "offer abierta", "offers abiertas")} en el DEX de Stellar.`
  ),
  "step.trustlines.title": message(
    () => "Remove trustlines",
    () => "Quitar las trustlines"
  ),
  "step.trustlines.batchTitle": message(
    ({ batch, total }: Batch) => `Remove trustlines (batch ${batch}/${total})`,
    ({ batch, total }) => `Quitar las trustlines (lote ${batch}/${total})`
  ),
  "step.trustlines.description": message(
    ({ count: n }: { count: number }) =>
      `Remove ${n} trustline${plural(n, "", "s")} to recover the base reserve.`,
    ({ count: n }) => `Quita ${count(n, "trustline", "trustlines")} para recuperar la reserva base.`
  ),
  "step.pool.title": message(
    ({ pair }: { pair: string }) => `Withdraw from the ${pair} pool`,
    ({ pair }) => `Retirar del pool ${pair}`
  ),
  "step.pool.emptyDescription": message(
    ({ pair, pool }: { pair: string; pool: string }) =>
      `Remove the empty share trustline of the ${pair} pool (${pool}).`,
    ({ pair, pool }) => `Quita la trustline de participaciones vacía del pool ${pair} (${pool}).`
  ),
  "step.pool.description": message(
    ({
      shares,
      pair,
      pool,
      sideA,
      sideB,
    }: {
      shares: string;
      pair: string;
      pool: string;
      sideA: string;
      sideB: string;
    }) =>
      `Withdraw all ${shares} shares of the ${pair} pool (${pool}) and remove its share ` +
      `trustline. You receive ${sideA} and ${sideB}.`,
    ({ shares, pair, pool, sideA, sideB }) =>
      `Retira las ${shares} participaciones del pool ${pair} (${pool}) y quita su trustline de ` +
      `participaciones. Recibes ${sideA} y ${sideB}.`
  ),
  "step.pool.side": message(
    ({ amount, asset }: Amount) => `at least ${amount} ${asset}`,
    ({ amount, asset }) => `al menos ${amount} ${asset}`
  ),
  "step.pool.sideRetired": message(
    ({ amount, asset }: Amount) =>
      `${amount} ${asset} returned to you as its issuer, which retires it`,
    ({ amount, asset }) =>
      `${amount} ${asset} devuelto a ti como su emisor, lo que lo retira de circulación`
  ),
};
