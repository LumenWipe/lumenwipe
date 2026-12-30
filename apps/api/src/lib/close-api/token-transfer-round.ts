import type { ErrorCode } from "@lumenwipe/types";
import { envelopeOps } from "@/lib/stellar/envelope-ops";
import type {
  AccountState,
  AssetDisposition,
  CloseTransaction,
  Network,
  TransferDestinations,
} from "@lumenwipe/types";
import {
  Account,
  Address,
  Contract,
  TransactionBuilder,
  nativeToScVal,
  rpc as stellarRpc,
  scValToNative,
  type Transaction,
} from "@stellar/stellar-sdk";
import { BASE_FEE_STROOPS, maxSorobanExitFeeStroops, TX_TIMEOUT_SECONDS } from "@/config/constants";
import { NETWORK_PASSPHRASES } from "@/config/networks";
import { assertStillHeld } from "@/lib/close-api/state-drift";
import { intentFromXdr } from "@/lib/stellar/intent/serialize";
import { withSummary } from "@/lib/stellar/intent/summary";
import { SorobanFeeSurgeError, sorobanInclusionFee } from "@/lib/stellar/soroban-fee";
import { formatTokenAmount } from "@/lib/utils/token-amounts";
import { CheckFailed, checkReason } from "@/i18n/check-failed";
import { english, localized, messageOf, text, Text } from "@/i18n/text";

/**
 * The Soroban token round (architecture.md §10, #161): one transaction per token the user chose
 * to transfer as-is, `token.transfer(account, destination, balance)`, built here and simulated
 * against the current ledger like every Soroban step. Runs after the exit round (an exit can pay
 * a token out) and before the classic close; the client submits, waits, and calls again, and the
 * next round finds the balance gone.
 *
 * This is not an exit adapter: the token is the user's own arbitrary contract, so it can never be
 * vouched for by the registry the exit runner gates on. What holds the line instead is the shape
 * of the call, checked here after simulation and again by the web anchor before signing: exactly
 * one operation, `transfer` on the chosen token with the account, the chosen destination, and the
 * live balance as its three arguments, and an authorization tree of plain single calls - every
 * entry under the account's own credentials, none with a nested call. A token whose `transfer`
 * asks the account to authorize anything else is refused by name, never signed.
 *
 * Tokens the user chose to leave need no transaction: a Soroban balance is contract data, not an
 * account subentry, so the merge proceeds with it in place.
 */

/** A token whose transfer cannot be built safely; the close builder turns it into its 422. */
export class TokenTransferBlockedError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string | Text
  ) {
    super(message instanceof Text ? english(message) : message);
    if (message instanceof Text) localized(this, { message });
    this.name = "TokenTransferBlockedError";
  }
}

export interface TokenTransferRoundDeps {
  rpc: Pick<stellarRpc.Server, "getFeeStats" | "simulateTransaction">;
}

export interface TokenTransferRound {
  transaction: CloseTransaction;
  /** Token transfers still to build after this one. */
  remainingSteps: number;
}

const CONTRACT_ID = /^C[A-Z2-7]{55}$/;
const I128_MAX = 2n ** 127n - 1n;

function shortContract(contract: string): string {
  return `${contract.slice(0, 4)}…${contract.slice(-4)}`;
}

function describeToken(accountState: AccountState, contract: string): string {
  const token = accountState.sorobanTokens?.tokens.find((t) => t.contract === contract);
  return token?.symbol ?? shortContract(contract);
}

/** Refuses a token answered `transfer` that has no account to send it to. */
export function assertTokenDestination(
  accountState: AccountState,
  token: string,
  transferDestinations: TransferDestinations
): string {
  const destination = transferDestinations[token];
  if (!destination) {
    throw new TokenTransferBlockedError(
      "transfer_destination_missing",
      text("token.destinationMissing", { name: describeToken(accountState, token) })
    );
  }
  return destination;
}

function tokenDecimals(accountState: AccountState, contract: string): number | null {
  return accountState.sorobanTokens?.tokens.find((t) => t.contract === contract)?.decimals ?? null;
}

/** The account's live balance of the token, by simulating `balance(account)`; null if unreadable. */
export async function liveTokenBalance(
  rpc: Pick<stellarRpc.Server, "simulateTransaction">,
  network: Network,
  account: string,
  token: string
): Promise<bigint | null> {
  const tx = new TransactionBuilder(new Account(account, "0"), {
    fee: String(BASE_FEE_STROOPS),
    networkPassphrase: NETWORK_PASSPHRASES[network],
  })
    .addOperation(new Contract(token).call("balance", new Address(account).toScVal()))
    .setTimeout(30)
    .build();
  const simulation = await rpc.simulateTransaction(tx);
  if (!stellarRpc.Api.isSimulationSuccess(simulation) || !simulation.result) return null;
  const native: unknown = scValToNative(simulation.result.retval);
  if (typeof native === "bigint") return native;
  if (typeof native === "number" && Number.isInteger(native)) return BigInt(native);
  return null;
}

/**
 * Refuses an assembled transfer whose shape is anything other than the one plain call the user
 * asked for. Everything here is re-checked by the web anchor; a mismatch is a bug in this round or
 * a token behaving in a way no transfer should, and either must stop before a signature.
 */
export function assertPlainTransfer(
  tx: Transaction,
  expected: { token: string; from: string; to: string; amount: bigint }
): void {
  const ops = envelopeOps(tx);
  if (ops.length !== 1) throw new CheckFailed(text("check.operationCount", { found: ops.length }));
  const op = ops[0]!;
  if (op.body.type !== "invokeHostFunction") {
    throw new CheckFailed(text("check.notInvocation"));
  }
  const host = op.body.invokeHostFunctionOp;
  const fn = host.hostFunction;
  if (fn.type !== "hostFunctionTypeInvokeContract") {
    throw new CheckFailed(text("check.notContractCall"));
  }
  const call = fn.invokeContract;
  if (Address.fromScAddress(call.contractAddress).toString() !== expected.token) {
    throw new CheckFailed(text("check.otherContract"));
  }
  if (call.functionName.toString() !== "transfer") throw new CheckFailed(text("check.notTransfer"));
  const args = call.args;
  if (args.length !== 3) throw new CheckFailed(text("check.transferArgs", { found: args.length }));
  const [from, to, amount] = args;
  if (Address.fromScVal(from!).toString() !== expected.from)
    throw new CheckFailed(text("check.fromNotAccount"));
  if (Address.fromScVal(to!).toString() !== expected.to)
    throw new CheckFailed(text("check.toNotDestination"));
  const amountNative: unknown = scValToNative(amount!);
  if (typeof amountNative !== "bigint" || amountNative !== expected.amount) {
    throw new CheckFailed(text("check.amountNotBalance"));
  }
  if (host.auth.length === 0) {
    throw new CheckFailed(text("check.noTransferAuth"));
  }
  for (const entry of host.auth) {
    if (entry.credentials.type !== "sorobanCredentialsSourceAccount") {
      throw new CheckFailed(text("check.foreignCredentials"));
    }
    const root = entry.rootInvocation;
    if (root.subInvocations.length > 0) {
      throw new CheckFailed(text("check.nestedCall"));
    }
    const rootFn = root.function;
    if (rootFn.type !== "sorobanAuthorizedFunctionTypeContractFn") {
      throw new CheckFailed(text("check.authNotContractCall"));
    }
    const authorized = rootFn.contractFn;
    if (
      Address.fromScAddress(authorized.contractAddress).toString() !== expected.token ||
      authorized.functionName.toString() !== "transfer"
    ) {
      throw new CheckFailed(text("check.authOtherThanTransfer"));
    }
    const authorizedArgs = authorized.args;
    if (
      authorizedArgs.length !== 3 ||
      Address.fromScVal(authorizedArgs[0]!).toString() !== expected.from ||
      Address.fromScVal(authorizedArgs[1]!).toString() !== expected.to ||
      scValToNative(authorizedArgs[2]!) !== expected.amount
    ) {
      throw new CheckFailed(text("check.transferDifferentArgs"));
    }
  }
  if (BigInt(tx.fee) > maxSorobanExitFeeStroops(tx.networkPassphrase)) {
    throw new CheckFailed(text("check.transferFee"));
  }
}

/**
 * Builds the next token transfer, or null when no held token is due to be transferred. A token
 * that cannot be read or whose transfer the ledger refuses stops the build by name: the user
 * chose to keep that balance, and every alternative would lose it.
 */
export async function buildTokenTransferRound(
  accountState: AccountState,
  dispositions: Record<string, AssetDisposition>,
  transferDestinations: TransferDestinations,
  network: Network,
  sequence: string,
  validUntilLedger: number,
  deps: TokenTransferRoundDeps
): Promise<TokenTransferRound | null> {
  const answered = Object.keys(dispositions).filter(
    (c) => CONTRACT_ID.test(c) && dispositions[c] === "transfer"
  );
  if (answered.length === 0) return null;
  // A token the user chose to move must be accounted for this round. Absent from the read because
  // its balance is now zero, it has moved and is done; absent because the ledger would not answer,
  // or because the read itself fell short, nothing here may assume it is gone.
  const read = accountState.sorobanTokens;
  const readFellShort =
    !read ||
    read.warnings.some(
      (w) => w.code === "soroban_tokens_partial" || w.code === "soroban_tokens_unreadable"
    );
  const unaccounted = answered.filter(
    (c) =>
      !read?.tokens.some((t) => t.contract === c) && (readFellShort || read.unreadable.includes(c))
  );
  if (unaccounted.length > 0) {
    throw new TokenTransferBlockedError(
      "soroban_token_unreadable",
      text("token.transferUnaccounted", {
        names: unaccounted.map((c) => describeToken(accountState, c)).join(", "),
      })
    );
  }
  const due = (read?.tokens ?? [])
    .filter((t) => answered.includes(t.contract))
    .sort((a, b) => (a.contract < b.contract ? -1 : 1));
  if (due.length === 0) return null;
  const passphrase = NETWORK_PASSPHRASES[network];
  const account = accountState.address;

  for (let i = 0; i < due.length; i++) {
    const { contract: token, balance: before } = due[i]!;
    const name = describeToken(accountState, token);
    const destination = assertTokenDestination(accountState, token, transferDestinations);
    const balance = await liveTokenBalance(deps.rpc, network, account, token);
    if (balance === null) {
      throw new TokenTransferBlockedError(
        "soroban_token_unreadable",
        text("token.transferBalanceUnreadable", { name, contract: shortContract(token) })
      );
    }
    assertStillHeld(token, BigInt(before), balance);
    if (balance <= 0n) continue;
    // `transfer` takes an i128; a token reporting more than that cannot be moved by this call.
    if (balance > I128_MAX) {
      throw new TokenTransferBlockedError(
        "soroban_token_unreadable",
        text("token.balanceTooLarge", { name })
      );
    }

    let inclusionFee: bigint;
    try {
      inclusionFee = await sorobanInclusionFee(deps.rpc);
    } catch (err) {
      if (!(err instanceof SorobanFeeSurgeError)) throw err;
      throw new TokenTransferBlockedError("soroban_token_transfer_failed", messageOf(err));
    }
    const raw = new TransactionBuilder(new Account(account, sequence), {
      fee: inclusionFee.toString(),
      networkPassphrase: passphrase,
    })
      .addOperation(
        new Contract(token).call(
          "transfer",
          new Address(account).toScVal(),
          new Address(destination).toScVal(),
          nativeToScVal(balance, { type: "i128" })
        )
      )
      .setTimeout(TX_TIMEOUT_SECONDS)
      .build();
    const simulation = await deps.rpc.simulateTransaction(raw);
    if (stellarRpc.Api.isSimulationRestore(simulation)) {
      throw new TokenTransferBlockedError(
        "soroban_token_needs_restore",
        text("token.needsRestore", { name })
      );
    }
    if (!stellarRpc.Api.isSimulationSuccess(simulation)) {
      throw new TokenTransferBlockedError(
        "soroban_token_transfer_failed",
        text("token.transferRefused", {
          name,
          destination: `${destination.slice(0, 4)}…${destination.slice(-4)}`,
        })
      );
    }
    let signable: Transaction;
    try {
      signable = stellarRpc.assembleTransaction(raw, simulation).build();
      assertPlainTransfer(signable, { token, from: account, to: destination, amount: balance });
    } catch (err) {
      throw new TokenTransferBlockedError(
        "soroban_token_transfer_unsafe",
        text("token.transferUnsafe", { name, reason: checkReason(err) })
      );
    }
    const xdrBase64 = signable.toXDR();
    return {
      transaction: {
        id: "tx-1",
        order: 0,
        dependsOn: [],
        xdr: xdrBase64,
        networkPassphrase: passphrase,
        sourceSequence: sequence,
        validUntilLedger,
        covers: ["HANDLE_ASSETS"],
        coversTargets: [token],
        intent: withSummary(
          intentFromXdr(xdrBase64, passphrase),
          text("summary.tokenSend", {
            amount: formatTokenAmount(balance.toString(), tokenDecimals(accountState, token)),
            name,
            destination: `${destination.slice(0, 4)}…${destination.slice(-4)}`,
          })
        ),
      },
      remainingSteps: due.length - i - 1,
    };
  }
  return null;
}
