import type { Keypair, rpc } from "@stellar/stellar-sdk";
import { getMediatorPublicKey, type Network } from "@/config/networks";
import {
  isRegistryFresh,
  lookupExchange,
  requiresMediatorForAddress,
} from "@/lib/exchange-registry";
import { readNativeBalance, readTrustlinesOnly } from "@/lib/stellar/account-state";
import { buildAccountPlan } from "@/lib/close-api/account-plan";
import { planBatch } from "@/lib/close-api/batch-plan";
import { buildCloseTransactions } from "@/lib/close-api/build-transactions";
import { readAccountState } from "@/lib/close-api/read-account";
import { startRound } from "@/lib/close-api/round-start";
import { validateTransferDestinations } from "@/lib/close-api/transfer-destinations";
import { getRpcServer, lastTransactionLedger, noteAccountLedger } from "@/lib/stellar/rpc";
import { readMemoRequired } from "@/lib/stellar/memo-required";
import {
  readAccountOnLedger,
  readAccountSequence,
  type AccountOnLedger,
} from "@/lib/stellar/account-sequence";
import { submitAndWait, type SubmitResult } from "@/lib/stellar/submit";
import { getMediatorKeypair } from "@/lib/stellar/mediator-server";
import { text } from "@/i18n/text";

export type Clock = () => Date;
export const CLOCK = Symbol("CLOCK");
export const defaultClock: Clock = () => new Date();

export interface ExchangeRegistryPort {
  lookup: typeof lookupExchange;
  isFresh: (now: Date) => boolean;
  requiresMediator: typeof requiresMediatorForAddress;
}
export const EXCHANGE_REGISTRY = Symbol("EXCHANGE_REGISTRY");
export const defaultExchangeRegistry: ExchangeRegistryPort = {
  lookup: lookupExchange,
  isFresh: isRegistryFresh,
  requiresMediator: requiresMediatorForAddress,
};

export type MemoRequiredReader = (address: string, network: Network) => Promise<boolean>;
const readMemoRequiredOnNetwork: MemoRequiredReader = (address, network) =>
  readMemoRequired(getRpcServer(network), address);

export type MergedAccountReader = (
  address: string,
  network: Network
) => Promise<AccountOnLedger | null>;
/** From the RPC, which the transaction being co-signed was checked against, and from no ledger
 *  before the account's last transaction. */
const readMergedAccountOnNetwork: MergedAccountReader = (address, network) => {
  const last = lastTransactionLedger(network, address);
  if (last > 0) noteAccountLedger(network, last);
  return readAccountOnLedger(getRpcServer(network), address, text("relay.accountToMerge"));
};

export interface AccountReaderPort {
  readNativeBalance: typeof readNativeBalance;
  readMemoRequired: MemoRequiredReader;
  readMergedAccount: MergedAccountReader;
}
export const ACCOUNT_READER = Symbol("ACCOUNT_READER");
export const defaultAccountReader: AccountReaderPort = {
  readNativeBalance,
  readMemoRequired: readMemoRequiredOnNetwork,
  readMergedAccount: readMergedAccountOnNetwork,
};

export interface MediatorKeyProvider {
  keypair(network: Network): Keypair | null;
  configuredPublicKey(network: Network): string;
}
export const MEDIATOR_KEY_PROVIDER = Symbol("MEDIATOR_KEY_PROVIDER");
export const defaultMediatorKeyProvider: MediatorKeyProvider = {
  keypair: (network) => getMediatorKeypair(network),
  configuredPublicKey: (network) => getMediatorPublicKey(network),
};

export type RpcServerFactory = (network: Network) => rpc.Server;
export const RPC_SERVER_FACTORY = Symbol("RPC_SERVER_FACTORY");
export const defaultRpcServerFactory: RpcServerFactory = getRpcServer;

export interface CloseReaderPort {
  readAccountState: typeof readAccountState;
  readTrustlinesOnly: typeof readTrustlinesOnly;
  buildAccountPlan: typeof buildAccountPlan;
  planBatch: typeof planBatch;
  readMemoRequired: MemoRequiredReader;
}
export const CLOSE_READER = Symbol("CLOSE_READER");
export const defaultCloseReader: CloseReaderPort = {
  readAccountState: (...args) => readAccountState(...args),
  readTrustlinesOnly: (...args) => readTrustlinesOnly(...args),
  buildAccountPlan: (...args) => buildAccountPlan(...args),
  planBatch: (...args) => planBatch(...args),
  readMemoRequired: (...args) => readMemoRequiredOnNetwork(...args),
};

export interface CloseBuilderPort {
  startRound: typeof startRound;
  buildCloseTransactions: typeof buildCloseTransactions;
  validateTransferDestinations: typeof validateTransferDestinations;
}
export const CLOSE_BUILDER = Symbol("CLOSE_BUILDER");
export const defaultCloseBuilder: CloseBuilderPort = {
  startRound: (...args) => startRound(...args),
  buildCloseTransactions: (...args) => buildCloseTransactions(...args),
  validateTransferDestinations: (...args) => validateTransferDestinations(...args),
};

export interface TransactionSubmitterPort {
  submitAndWait(signedXdr: string, network: Network): Promise<SubmitResult>;
}
export const TRANSACTION_SUBMITTER = Symbol("TRANSACTION_SUBMITTER");
export const submitterFor = (serverFor: RpcServerFactory): TransactionSubmitterPort => ({
  submitAndWait: (signedXdr, network) => submitAndWait(signedXdr, network, undefined, serverFor),
});

export type AccountSequenceReader = (address: string, network: Network) => Promise<bigint | null>;
export const ACCOUNT_SEQUENCE_READER = Symbol("ACCOUNT_SEQUENCE_READER");
export const defaultAccountSequenceReader: AccountSequenceReader = (address, network) =>
  readAccountSequence(getRpcServer(network), address);
