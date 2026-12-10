import { count, message } from "./define";

const ADD_BY_ADDRESS_EN = "Add any you know of by contract address.";
const ADD_BY_ADDRESS_ES = "Agrega los que conozcas por su dirección de contrato.";

/** A contract the user typed in that discovery did not check as a Soroban token, and why. */
export interface IgnoredTokenContract {
  contract: string;
  reason: "not_a_contract" | "stellar_asset";
}

/** The allowance sources whose scan a warning can name. */
export type AllowanceScan = "events" | "registry";

const SCAN_EN: Record<AllowanceScan, string> = {
  events: "approval event",
  registry: "known-contract",
};

const SCAN_ES: Record<AllowanceScan, string> = {
  events: "El escaneo de eventos de aprobación",
  registry: "El escaneo de contratos conocidos",
};

const detailEn = (detail: string | undefined): string => (detail ? ` (${detail})` : "");
const detailEs = (detail: string | undefined): string => (detail ? ` (${detail})` : "");

/** The plain-language text of the account read, the allowance read, a revocation and a path lookup. */
export const ACCOUNT_MESSAGES = {
  "account.readFailed": message(
    () => "Failed to fetch account data",
    () => "No se pudieron leer los datos de la cuenta"
  ),
  "account.stateChanged": message(
    () => "This account changed while it was being read. Nothing was submitted. Please try again.",
    () => "Esta cuenta cambió mientras se leía. No se envió nada. Vuelve a intentarlo."
  ),
  "account.allowancesReadFailed": message(
    () => "Failed to read allowances",
    () => "No se pudieron leer los permisos"
  ),
  "account.pathLookupFailed": message(
    () => "Failed to fetch conversion path",
    () => "No se pudo obtener la ruta de conversión"
  ),
  "account.revoke.ownerNotFound": message(
    () => "The owner account does not exist on this network",
    () => "La cuenta dueña del permiso no existe en esta red"
  ),
  "account.revoke.buildFailed": message(
    () => "Failed to build the revocation transaction",
    () => "No se pudo armar la transacción de revocación"
  ),
  "account.revoke.needsRestore": message(
    () =>
      "This token's ledger entries are archived and must be restored before the allowance can " +
      "be revoked. Restore them through the token's own interface, then retry.",
    () =>
      "Las entradas de ledger de este token están archivadas y hay que restaurarlas antes de " +
      "poder revocar el permiso. Restáuralas desde la propia interfaz del token y vuelve a " +
      "intentarlo."
  ),
  "account.revoke.simulationFailed": message(
    () =>
      "The network refused this revocation when simulated. The token or spender contract may no " +
      "longer exist, or the allowance may already be gone.",
    () =>
      "La red rechazó esta revocación al simularla. Puede que el contrato del token o del " +
      "gastador ya no exista, o que el permiso ya no esté."
  ),
  "account.revoke.unsafe": message(
    ({ reason }: { reason: string }) =>
      `This revocation could not be offered for signing: ${reason}.`,
    ({ reason }) => `Esta revocación no se pudo ofrecer para firmar: ${reason}.`
  ),
  "account.revokeCheck.operationCount": message(
    ({ found }: { found: number }) => `expected one operation, found ${found}`,
    ({ found }) => `se esperaba una operación y hay ${found}`
  ),
  "account.revokeCheck.notInvocation": message(
    () => "the operation is not a contract invocation",
    () => "la operación no es una invocación de contrato"
  ),
  "account.revokeCheck.notContractCall": message(
    () => "the invocation is not a contract call",
    () => "la invocación no es una llamada a un contrato"
  ),
  "account.revokeCheck.otherContract": message(
    () => "the call targets a different contract",
    () => "la llamada apunta a otro contrato"
  ),
  "account.revokeCheck.notApprove": message(
    () => "the call is not approve",
    () => "la llamada no es approve"
  ),
  "account.revokeCheck.argumentCount": message(
    ({ found }: { found: number }) => `approve takes four arguments, found ${found}`,
    ({ found }) => `approve recibe cuatro argumentos y hay ${found}`
  ),
  "account.revokeCheck.fromNotAccount": message(
    () => "from is not the account",
    () => "from no es la cuenta"
  ),
  "account.revokeCheck.otherSpender": message(
    () => "spender is not the one being revoked",
    () => "spender no es el gastador que se revoca"
  ),
  "account.revokeCheck.amountNotZero": message(
    () => "the amount is not zero - this is not a revocation",
    () => "el monto no es cero, así que esto no es una revocación"
  ),
  "account.revokeCheck.noAuthorization": message(
    () => "the simulation produced no authorization for the revocation",
    () => "la simulación no produjo ninguna autorización para la revocación"
  ),
  "account.revokeCheck.foreignCredentials": message(
    () => "an authorization entry carries credentials other than the account's own",
    () => "una entrada de autorización lleva credenciales que no son las de la propia cuenta"
  ),
  "account.revokeCheck.nestedCall": message(
    () => "the token asks the account to authorize a nested call",
    () => "el token le pide a la cuenta que autorice una llamada anidada"
  ),
  "account.revokeCheck.notPlainCall": message(
    () => "an authorization entry is not a plain contract call",
    () => "una entrada de autorización no es una llamada simple a un contrato"
  ),
  "account.revokeCheck.otherCall": message(
    () => "an authorization entry authorizes a call other than this revocation",
    () => "una entrada de autorización autoriza una llamada distinta de esta revocación"
  ),
  "account.revokeCheck.otherArguments": message(
    () => "an authorization entry authorizes an approve call with different arguments",
    () => "una entrada de autorización autoriza una llamada a approve con otros argumentos"
  ),
  "account.revokeCheck.feeTooHigh": message(
    () => "the fee exceeds what a revocation can need",
    () => "la comisión supera lo que una revocación puede necesitar"
  ),
  "account.tokens.scanFailed": message(
    ({ reason }: { reason: string }) =>
      "Soroban token balances could not be read for this account " +
      `(${reason}); a token it holds may be ` +
      `missing here. ${ADD_BY_ADDRESS_EN}`,
    ({ reason }) =>
      `No se pudieron leer los saldos de tokens de Soroban de esta cuenta (${reason}); puede ` +
      `que aquí falte un token que tiene. ${ADD_BY_ADDRESS_ES}`
  ),
  "account.tokens.capped": message(
    ({ skipped, max }: { skipped: number; max: number }) =>
      `${skipped} possible token contract(s) were not checked: at most ` +
      `${max} are read per analysis. Add any you know you hold by contract address.`,
    ({ skipped, max }) =>
      `No se revisaron ${count(skipped, "posible contrato de token", "posibles contratos de token")}: ` +
      `se leen como máximo ${max} por análisis. Agrega los que sepas que tienes por su dirección ` +
      "de contrato."
  ),
  "account.tokens.instancesUnreadable": message(
    ({ candidates, reason }: { candidates: number; reason: string }) =>
      `The ${candidates} possible Soroban token contract(s) could not be checked on the ` +
      `ledger (${reason}). Retry the analysis; any balance they hold is not shown here.`,
    ({ candidates, reason }) =>
      candidates === 1
        ? `No se pudo revisar en el ledger el posible contrato de token de Soroban (${reason}). ` +
          "Vuelve a hacer el análisis; aquí no se muestra ningún saldo que tenga."
        : `No se pudieron revisar en el ledger los ${candidates} posibles contratos de token de ` +
          `Soroban (${reason}). Vuelve a hacer el análisis; aquí no se muestra ningún saldo que ` +
          "tengan."
  ),
  "account.tokens.manualIgnored": message(
    ({ ignored, network }: { ignored: readonly IgnoredTokenContract[]; network: string }) =>
      `Not checked as a Soroban token: ${ignored
        .map(({ contract, reason }) =>
          reason === "not_a_contract"
            ? `${contract} is not a contract on ${network}`
            : `${contract} is a Stellar asset's contract; that balance is its trustline`
        )
        .join("; ")}.`,
    ({ ignored, network }) =>
      `No se revisó como token de Soroban: ${ignored
        .map(({ contract, reason }) =>
          reason === "not_a_contract"
            ? `${contract} no es un contrato en ${network}`
            : `${contract} es el contrato de un activo de Stellar; ese saldo es su trustline`
        )
        .join("; ")}.`
  ),
  "account.tokens.balanceUnreadable": message(
    ({ unreadable, contracts }: { unreadable: number; contracts: string }) =>
      `${unreadable} token contract(s) credited this account but would not report a ` +
      `balance (${contracts}). They may be broken or hostile; ` +
      "anything they hold cannot be moved by this close and stays with the address.",
    ({ unreadable, contracts }) =>
      `${count(unreadable, "contrato de token le acreditó", "contratos de token le acreditaron")} ` +
      `fondos a esta cuenta pero no ${unreadable === 1 ? "informa" : "informan"} un saldo ` +
      `(${contracts}). Puede que ${unreadable === 1 ? "esté roto o sea hostil" : "estén rotos o sean hostiles"}; ` +
      `este cierre no puede mover lo que ${unreadable === 1 ? "tenga" : "tengan"}, que se queda en la dirección.`
  ),
  "account.tokens.sourcesFailed": message(
    ({ sources }: { sources: string }) =>
      `Not every source of Soroban token balances answered (${sources}), so a token this ` +
      `account holds may be missing here. ${ADD_BY_ADDRESS_EN}`,
    ({ sources }) =>
      `No respondieron todas las fuentes de saldos de tokens de Soroban (${sources}), así que ` +
      `puede que aquí falte un token que tiene esta cuenta. ${ADD_BY_ADDRESS_ES}`
  ),
  "account.allowances.indexerStoppedEarly": message(
    ({ detail }: { detail: string }) =>
      `The StellarIndex scan stopped early (${detail}), so an older approval may be ` +
      "missing from this list.",
    ({ detail }) =>
      `El escaneo de StellarIndex se detuvo antes de tiempo (${detail}), así que puede que ` +
      "falte en esta lista una aprobación más antigua."
  ),
  "account.allowances.scanFailed": message(
    ({ scan, detail }: { scan: AllowanceScan; detail: string | undefined }) =>
      `The ${SCAN_EN[scan]} scan did not finish` +
      `${detailEn(detail)}, so this list may be incomplete.`,
    ({ scan, detail }) =>
      `${SCAN_ES[scan]} no terminó${detailEs(detail)}, así que puede que esta lista esté ` +
      "incompleta."
  ),
  "account.allowances.scanSkipped": message(
    ({ scan, detail }: { scan: AllowanceScan; detail: string | undefined }) =>
      `The ${SCAN_EN[scan]} scan was not run` +
      `${detailEn(detail)}, so this list may be incomplete.`,
    ({ scan, detail }) =>
      `${SCAN_ES[scan]} no se hizo${detailEs(detail)}, así que puede que esta lista esté ` +
      "incompleta."
  ),
  "account.allowances.eventScanStoppedEarly": message(
    ({ detail }: { detail: string }) =>
      `The approval event scan stopped early (${detail}), so this list may be ` +
      `incomplete - both newer approvals in the window it was reading and anything in the ` +
      `older windows it never reached.`,
    ({ detail }) =>
      `El escaneo de eventos de aprobación se detuvo antes de tiempo (${detail}), así que ` +
      "puede que esta lista esté incompleta: tanto aprobaciones más recientes en la ventana " +
      "que estaba leyendo como cualquier cosa en las ventanas más antiguas a las que no llegó."
  ),
  "account.allowances.capped": message(
    ({ skipped, max }: { skipped: number; max: number }) =>
      `${skipped} possible (token, spender) pair(s) were not checked: at ` +
      `most ${max} are read per request.`,
    ({ skipped, max }) =>
      `No se revisaron ${count(skipped, "posible par (token, gastador)", "posibles pares (token, gastador)")}: ` +
      `se leen como máximo ${max} por solicitud.`
  ),
  "account.allowances.unreadable": message(
    ({ unreadable }: { unreadable: number }) =>
      `${unreadable} candidate token/spender pair(s) did not answer allowance() and ` +
      "could not be checked. An outstanding approval there would not be shown here.",
    ({ unreadable }) =>
      `${count(unreadable, "par candidato token/gastador no respondió", "pares candidatos token/gastador no respondieron")} ` +
      `a allowance() y no se ${unreadable === 1 ? "pudo" : "pudieron"} revisar. Una aprobación ` +
      "vigente ahí no se mostraría aquí."
  ),
  "account.invalidAddress": message(
    () => "Invalid Stellar address",
    () => "La dirección de Stellar no es válida"
  ),
};
