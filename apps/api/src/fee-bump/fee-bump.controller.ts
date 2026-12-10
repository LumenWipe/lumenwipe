import { Body, Controller, HttpCode, Inject, Param, Post, Req, Res } from "@nestjs/common";
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from "@nestjs/swagger";
import {
  FeeBumpTransaction,
  Transaction,
  TransactionBuilder,
  extractBaseAddress,
} from "@stellar/stellar-sdk";
import { FeeBumpRequestDto } from "./dto/fee-bump.dto";
import { FeeBumpSponsorResponseDto } from "./dto/fee-bump-responses.dto";
import { actsForOneAccount, isAllowedWindDownOperation } from "./fee-bump-validation";
import { ApiErrorResponse, ApiBodyErrorResponses } from "@/common/api-error-response.decorator";
import { NETWORK_PASSPHRASES, type Network } from "@/config/networks";
import { NetworkPipe } from "@/common/pipes/network.pipe";
import { BASE_FEE_STROOPS, MAX_FEE_BUMP_STROOPS } from "@/config/constants";
import { getFeeAccountKeypair } from "@/lib/stellar/fee-account";
import { readKillSwitches } from "@/config/kill-switches";
import { fail } from "@/common/fail";
import {
  ACCOUNT_SEQUENCE_READER,
  CLOCK,
  type AccountSequenceReader,
  type Clock,
} from "@/common/ports";
import { LiveReadError } from "@/lib/stellar/live-trustline";
import type { AuthedRequest } from "@/auth/api-key.guard";
import { validityProblem, VALIDITY_MESSAGES } from "@/lib/stellar/validity-window";
import { SPONSORSHIP_BUDGET, type SponsorshipBudget } from "./sponsorship-budget";
import { ApiLocaleHeader } from "@/i18n/api-locale-header.decorator";
import { text } from "@/i18n/text";

/**
 * Sponsors the fee of a wind-down transaction for an account that cannot pay its own way
 * (architecture.md §8.1): a reserve-locked account rejects even the base fee with
 * `txINSUFFICIENT_BALANCE`, since paying it would take the account below its reserve.
 *
 * The user builds and signs the inner transaction in the browser exactly as in every other
 * close step, with its own fee left at zero. This endpoint wraps it in a CAP-15 fee-bump
 * envelope whose fee source is a dedicated, lightly funded account, signs only the outer
 * envelope, and returns it - the client submits it through the same `/submit` endpoint every
 * other step uses, unchanged.
 *
 * The inner transaction's own signature covers its exact contents (operations, amounts,
 * destinations, sequence number), so wrapping it cannot alter any of that without invalidating
 * the signature the user already gave - this endpoint decides only WHETHER to sponsor, never
 * what the transaction does. Never returns the outer signature over a transaction whose
 * operations are not all recognized wind-down shapes: an unrelated transaction cannot buy a
 * free fee here just by being handed to this endpoint (threat-model.md §6).
 */
@ApiTags("fee-bump")
@ApiBearerAuth("api-key")
@ApiParam({ name: "network", enum: ["testnet", "mainnet"] })
@ApiErrorResponse(401, "Missing or invalid API key.", ["unauthorized"])
@ApiErrorResponse(403, "The API key is not scoped to this network.", ["key_network_not_allowed"])
@ApiErrorResponse(429, "Rate limit exceeded for this key.", ["rate_limited"])
@ApiLocaleHeader()
@Controller("v1/:network/fee-bump")
export class FeeBumpController {
  constructor(
    @Inject(SPONSORSHIP_BUDGET) private readonly budget: SponsorshipBudget,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ACCOUNT_SEQUENCE_READER) private readonly sequences: AccountSequenceReader
  ) {}

  @ApiErrorResponse(400, "Missing/invalid transaction or disallowed structure.", [
    "invalid_network",
    "missing_transaction",
    "invalid_transaction_xdr",
    "inner_fee_not_zero",
    "operation_not_sponsorable",
    "fee_bump_exceeds_cap",
    "time_bounds_required",
    "transaction_expired",
    "sponsor_source_unusable",
    "invalid_body",
  ])
  @ApiErrorResponse(
    429,
    "Rate limit exceeded for this key, or the fee sponsor's daily budget for this request is used up.",
    ["rate_limited", "sponsorship_budget_exhausted"]
  )
  @ApiErrorResponse(
    503,
    "Sponsored-fee flow not configured on this server or paused, or the account could not be read.",
    ["fee_bump_not_configured", "fee_sponsorship_paused", "service_unavailable"]
  )
  @ApiBodyErrorResponses()
  @Post("sponsor")
  @HttpCode(200)
  @ApiOperation({ summary: "Sponsor a wind-down transaction's fee for a reserve-locked account." })
  @ApiBody({ type: FeeBumpRequestDto })
  @ApiResponse({
    status: 200,
    description: "The transaction wrapped in a fee-bump envelope and signed (base64 XDR).",
    type: FeeBumpSponsorResponseDto,
  })
  async sponsor(
    @Param("network", new NetworkPipe(text("envelope.invalidNetworkBare"))) network: Network,
    @Body() body: { transaction?: string },
    @Req() req: Pick<AuthedRequest, "apiKeyLabel">,
    @Res({ passthrough: true }) res?: { setHeader(name: string, value: string): unknown }
  ) {
    if (!readKillSwitches(network).feeSponsorship) {
      fail(
        "fee_sponsorship_paused",
        "Fee sponsorship is paused right now. Analyze the account again to see what it needs.",
        503
      );
    }
    const feeAccount = getFeeAccountKeypair(network);
    if (!feeAccount) {
      fail(
        "fee_bump_not_configured",
        "Sponsored-fee closes are not configured on this server.",
        503
      );
    }

    if (!body?.transaction) fail("missing_transaction", "Missing transaction", 400);

    const passphrase = NETWORK_PASSPHRASES[network];
    let parsed: Transaction | FeeBumpTransaction;
    try {
      parsed = TransactionBuilder.fromXDR(body.transaction, passphrase);
    } catch {
      fail("invalid_transaction_xdr", "Invalid transaction XDR", 400);
    }
    // A fee-bump envelope cannot itself be wrapped in another fee-bump - CAP-15 has no such
    // construct, and buildFeeBumpTransaction below only accepts a plain Transaction.
    if (!(parsed instanceof Transaction)) {
      fail("invalid_transaction_xdr", "A fee-bump envelope cannot itself be sponsored", 400);
    }
    const tx: Transaction = parsed;

    // The whole point of sponsorship: the inner transaction pays nothing itself, so the account
    // never needs to hold enough to cover its own fee.
    if (tx.fee !== "0") {
      fail(
        "inner_fee_not_zero",
        "The transaction to sponsor must have its own fee set to zero.",
        400
      );
    }

    const now = this.clock();
    const validity = validityProblem(tx, now);
    if (validity) {
      fail(
        validity === "expired" ? "transaction_expired" : "time_bounds_required",
        VALIDITY_MESSAGES[validity],
        400
      );
    }

    if (tx.operations.length === 0 || !tx.operations.every(isAllowedWindDownOperation)) {
      fail(
        "operation_not_sponsorable",
        "This transaction contains an operation the sponsored-fee flow does not cover.",
        400
      );
    }

    // Every operation must act for the transaction's own source: Stellar lets each operation
    // name its own, so without this a caller could bundle wind-down-shaped operations for
    // several unrelated accounts into one envelope, each passing the check above in isolation.
    if (!actsForOneAccount(tx)) {
      fail(
        "operation_not_sponsorable",
        "Every operation in a sponsored transaction must act for the same account.",
        400
      );
    }

    // Only the next transaction of an existing account can land, so nothing else is worth a
    // signature or a share of the day's budget.
    const source = extractBaseAddress(tx.source);
    let sequence: bigint | null;
    try {
      sequence = await this.sequences(source, network);
    } catch (err) {
      if (err instanceof LiveReadError) fail("service_unavailable", err.message, 503);
      throw err;
    }
    if (sequence === null || BigInt(tx.sequence) !== sequence + 1n) {
      fail(
        "sponsor_source_unusable",
        "The account to sponsor does not exist, or this transaction is not its next one. Request a new transaction and sign it again.",
        400
      );
    }

    const feeBumpTx = TransactionBuilder.buildFeeBumpTransaction(
      feeAccount,
      String(BASE_FEE_STROOPS),
      tx,
      passphrase
    );

    // Deterministic given a fixed per-operation base fee and the protocol's own 100-operation
    // ceiling, but checked explicitly anyway: the documented mitigation is a fee cap, not an
    // inference from how the fee happens to be computed today.
    if (BigInt(feeBumpTx.fee) > BigInt(MAX_FEE_BUMP_STROOPS)) {
      fail("fee_bump_exceeds_cap", "The sponsored fee exceeds what this endpoint will cover", 400);
    }

    feeBumpTx.sign(feeAccount);
    const envelope = feeBumpTx.toEnvelope().toXDR("base64");

    const exhausted = this.budget.reserve(
      {
        network,
        source,
        key: req.apiKeyLabel ?? "",
        innerHash: Buffer.from(tx.hash()).toString("hex"),
        fee: BigInt(feeBumpTx.fee),
      },
      now
    );
    if (exhausted) {
      res?.setHeader("Retry-After", String(secondsUntilNextUtcDay(now)));
      fail(
        "sponsorship_budget_exhausted",
        "Sponsored fees for this request have reached today's limit. Try again tomorrow, or fund the account so it can pay its own fee.",
        429,
        { scope: exhausted }
      );
    }
    return { transaction: envelope };
  }
}

function secondsUntilNextUtcDay(now: Date): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}
