import { Inject, Injectable, Logger } from "@nestjs/common";
import { Transaction } from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASES, type Network } from "@/config/networks";
import { isValidGAddress } from "@/lib/utils/validation";
import { AccountNotFoundError } from "@/lib/utils/errors";
import { forwardExceedsMergedBalance, forwardLeavesBalanceBehind } from "./mediator-validation";
import {
  envelopeMemoProblem,
  envelopeMemoSatisfiesAccountRule,
  memoRuleFor,
  needsLedgerMemoRead,
} from "@/lib/close-api/memo-rules";
import { LiveReadError } from "@/lib/stellar/live-trustline";
import { relayKey } from "@/lib/stellar/mediator-server";
import { fail } from "@/common/fail";
import { english, localized, messageOf, text } from "@/i18n/text";
import { readKillSwitches } from "@/config/kill-switches";
import { MIN_MEDIATOR_FORWARD_STROOPS } from "@/config/constants";
import { stroopsToXlm, xlmToStroops } from "@/lib/utils/amounts";
import { validityProblem, VALIDITY_MESSAGES } from "@/lib/stellar/validity-window";
import {
  ACCOUNT_READER,
  CLOCK,
  EXCHANGE_REGISTRY,
  MEDIATOR_KEY_PROVIDER,
  type AccountReaderPort,
  type Clock,
  type ExchangeRegistryPort,
  type MediatorKeyProvider,
} from "@/common/ports";

@Injectable()
export class MediatorSigningService {
  private readonly logger = new Logger(MediatorSigningService.name);

  constructor(
    @Inject(MEDIATOR_KEY_PROVIDER) private readonly keys: MediatorKeyProvider,
    @Inject(EXCHANGE_REGISTRY) private readonly registry: ExchangeRegistryPort,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ACCOUNT_READER) private readonly accounts: AccountReaderPort
  ) {}

  /**
   * Co-signs the shared-mediator forward payment. Validates the exact
   * [accountMerge → mediator, payment mediator → destination] shape and only
   * then adds the mediator signature; it can never change destination/amount.
   */
  async sign(network: Network, body: { transaction?: string }): Promise<{ transaction: string }> {
    if (!readKillSwitches(network).mediatorForward) {
      fail("exchange_forward_paused", text("relay.forwardPaused"), 503);
    }
    const relay = relayKey(this.keys, network);
    if (relay.state === "not_configured") {
      fail("mediator_not_configured", text("relay.notConfigured"), 503);
    }
    if (relay.state === "mismatch") {
      this.logger.error("the mediator key does not match its configured public key");
      fail("mediator_key_misconfiguration", text("relay.keyMismatch"), 503);
    }
    const mediatorKeypair = relay.keypair;
    const mediator = mediatorKeypair.publicKey();

    if (!body?.transaction) fail("missing_transaction", text("relay.missingTransaction"), 400);

    let tx: Transaction;
    try {
      tx = new Transaction(body.transaction, NETWORK_PASSPHRASES[network]);
    } catch {
      fail("invalid_transaction_xdr", text("relay.invalidTransactionXdr"), 400);
    }

    const [merge, transfer] = tx.operations;

    if (
      tx.operations.length !== 2 ||
      merge?.type !== "accountMerge" ||
      transfer?.type !== "payment"
    ) {
      fail("transaction_structure_not_allowed", text("relay.structureNotAllowed"), 400);
    }

    if (
      merge.source === mediator ||
      merge.destination !== mediator ||
      transfer.source !== mediator ||
      transfer.destination === mediator ||
      !transfer.asset.isNative() ||
      BigInt(xlmToStroops(transfer.amount)) < MIN_MEDIATOR_FORWARD_STROOPS
    ) {
      fail("transaction_structure_not_allowed", text("relay.structureNotAllowed"), 400);
    }

    // The mediator must not be the transaction's fee/sequence source (that would consume
    // its sequence number and make it pay the fee) nor the account being merged.
    const mergedSource = merge.source ?? tx.source;
    if (tx.source === mediator || mergedSource === mediator || !isValidGAddress(mergedSource)) {
      fail("transaction_structure_not_allowed", text("relay.structureNotAllowed"), 400);
    }

    const validity = validityProblem(tx, this.clock());
    if (validity) {
      fail(
        validity === "expired" ? "transaction_expired" : "time_bounds_required",
        VALIDITY_MESSAGES[validity],
        400
      );
    }

    // A muxed forward destination is never built by the close API and has no data entry to read.
    if (!isValidGAddress(transfer.destination)) {
      fail("transaction_structure_not_allowed", text("relay.structureNotAllowed"), 400);
    }
    const exchange = this.registry.lookup(transfer.destination, network);
    const requiredOnChain = needsLedgerMemoRead(exchange, envelopeMemoSatisfiesAccountRule(tx.memo))
      ? await this.memoRequiredOnChain(transfer.destination, network)
      : false;
    const memoProblem = envelopeMemoProblem(tx.memo, memoRuleFor(exchange, requiredOnChain));
    if (memoProblem) {
      fail(memoProblem.code, messageOf(memoProblem), 422, memoProblem.details);
    }

    // Bound the forward payment to what the merge delivers - defense-in-depth against a
    // naive/accidental over-forward on this public endpoint. This is not a full guarantee
    // against an active adversary (see forwardExceedsMergedBalance for the TOCTOU limit);
    // the primary protection stays the operational invariant that the mediator holds no
    // surplus. Fail closed: if the balance can't be read, do not co-sign.
    const merged = await this.readOr503(() =>
      this.accounts.readMergedAccount(mergedSource, network)
    );
    if (!merged) fail("merged_account_not_found", text("relay.mergedAccountNotFound"), 400);
    if (mergedSource === tx.source) {
      const builtOn = BigInt(tx.sequence) - 1n;
      // A balance from before the account's last transaction is the provider's delay, not a change.
      if (merged.sequence < builtOn) {
        const behind = new LiveReadError(text("relay.accountToMerge"));
        fail("service_unavailable", messageOf(behind), 503);
      }
      if (merged.sequence > builtOn) fail("state_changed", text("relay.balanceChanged"), 409);
    }
    const mergedBalance = stroopsToXlm(merged.balanceStroops);
    if (forwardExceedsMergedBalance(transfer.amount, mergedBalance, Number(tx.fee))) {
      fail("forward_amount_exceeds_balance", text("relay.forwardExceedsBalance"), 400);
    }
    if (forwardLeavesBalanceBehind(transfer.amount, mergedBalance, Number(tx.fee))) {
      fail("state_changed", text("relay.balanceChanged"), 409);
    }

    tx.sign(mediatorKeypair);
    return { transaction: tx.toEnvelope().toXDR("base64") };
  }

  private memoRequiredOnChain(address: string, network: Network): Promise<boolean> {
    return this.readOr503(() => this.accounts.readMemoRequired(address, network));
  }

  private async readOr503<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (err) {
      if (err instanceof LiveReadError) {
        fail("service_unavailable", messageOf(err), 503);
      }
      throw err;
    }
  }

  async checkDestination(network: Network, address: string) {
    // Whether this server can actually co-sign the mediator flow: the same decision sign makes.
    const available = relayKey(this.keys, network).state === "usable";
    const registryFresh = this.registry.isFresh(this.clock());

    const exchange = this.registry.lookup(address, network);
    if (exchange) {
      const reason = text("relay.check.exchange", { name: exchange.name });
      return localized(
        {
          requiresMediator: exchange.requiresMediator,
          reason: english(reason),
          requiresMemo: exchange.requiresMemo,
          memoType: exchange.memoType,
          exchangeName: exchange.name,
          available,
          registryFresh,
        },
        { reason }
      );
    }

    try {
      await this.accounts.readNativeBalance(address, network);
    } catch (err) {
      if (err instanceof AccountNotFoundError) {
        const reason = text("relay.check.missing");
        return localized(
          {
            requiresMediator: false,
            reason: english(reason),
            requiresMemo: false,
            memoType: null,
            exchangeName: null,
            available,
            registryFresh,
          },
          { reason }
        );
      }
      throw err;
    }
    const requiresMemo = await this.memoRequiredOnChain(address, network);
    const reason = text(requiresMemo ? "relay.check.memoRequired" : "relay.check.mergeable");
    return localized(
      {
        requiresMediator: false,
        reason: english(reason),
        requiresMemo,
        memoType: requiresMemo ? ("text" as const) : null,
        exchangeName: null,
        available,
        registryFresh,
      },
      { reason }
    );
  }
}
