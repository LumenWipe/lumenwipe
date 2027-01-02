import type {
  AccountState,
  AssetDisposition,
  ClaimableBalanceSelection,
  ClassicConversionQuote,
  DecisionAnswer,
  DecisionPoint,
  PlanBlocker,
  SorobanTokenBalance,
  TokenQuoteFlag,
  TokenUnquotedReason,
  TransferDestinations,
  Trustline,
} from "@lumenwipe/types";
import { stroopsToFixedXlm, xlmToStroops } from "@/lib/utils/amounts";
import { isIssuedBy } from "@/lib/utils/assets";
import {
  claimStatus,
  claimableFromEpoch,
  ownClaimPredicate,
  predicateBlockedNote,
} from "@/lib/stellar/claim-predicates";
import {
  trustlineReserveShortfallStroops,
  trustlineShortfallNote,
} from "@/lib/stellar/claim-reserve";
import { StrKey } from "@stellar/stellar-sdk";
import {
  UNSUPPORTED_ADDRESS_MESSAGES,
  UNSUPPORTED_ADDRESS_TEXTS,
  unsupportedAddressKind,
  type UnsupportedAddressKind,
} from "@/lib/utils/validation";
import type { IssuanceSummary } from "@/lib/close-api/issuance-preflight";
import type { Network } from "@/config/networks";
import type { ConversionProvider } from "@/lib/kill-switches/blockers";
import { lookupExchange } from "@/lib/exchange-registry";
import { assetsArrivingFromExits } from "@/lib/close-api/exit-payouts";
import { addAmounts, poolProceedsPerAsset } from "@/lib/stellar/tx-builder/pool-withdrawal";
import {
  carryTexts,
  codedMessage,
  english,
  localized,
  optionNote,
  text,
  type Text,
} from "@/i18n/text";
import { shortContract, type LeavableExitTarget } from "@/lib/defi-exits/plan-exits";

/**
 * Stable id for the unrecognized-destination acknowledgement, scoped to the address it is
 * about: "destination:G...". The scoping is the point. An answer carries only an id and a
 * choice (`DecisionAnswer`), so an id that did not name the address would make the
 * acknowledgement a bare boolean a caller could carry from one destination to another - the
 * caller confirms control of a wallet, then edits the destination to an exchange deposit
 * address and resends the same answers, and the gate below waves it through. Scoping by
 * address makes that structurally impossible, and matches how every other decision here is
 * keyed (`assetDecisionId`, `claimableBalanceDecisionId`).
 */
export function destinationDecisionId(address: string): string {
  return `destination:${address}`;
}

// The only choice that resolves it. Naming it after what the caller is asserting, rather
// than a generic "acknowledged", keeps the claim legible in an API log or an SDK call site.
export const DESTINATION_ACK_CHOICE = "i_control_this_address";

// Derives the acknowledgement required when the destination is not in the exchange registry.
//
// Absence from the registry is not evidence that an address is a personal wallet - the registry
// holds 20 curated deposit addresses, so every address any exchange issues from here on is
// unrecognized by default. Treating "unknown" as "personal wallet" is what makes a direct
// ACCOUNT_MERGE into an exchange deposit address possible, and exchanges credit only Payment
// operations carrying a memo: the merge succeeds on-chain and the funds are never credited to
// anyone. There is no error, and the source account no longer exists to investigate from.
//
// We cannot tell an exchange address from a personal one, so the only party who can resolve this
// is the caller, who knows where the address came from. No default: like a claimable balance the
// account cannot yet claim, this is never silently resolved.
export function deriveDestinationDecisionPoints(
  destination: string | null,
  network: Network
): DecisionPoint[] {
  if (!destination || lookupExchange(destination, network) !== null) return [];
  return [
    {
      id: destinationDecisionId(destination),
      type: "confirmation" as const,
      subject: { kind: "destination", address: destination },
      options: [optionNote(DESTINATION_ACK_CHOICE, text("note.destinationWallet"))],
      default: "",
      required: true,
    },
  ];
}

// True when the caller has explicitly asserted control of THIS destination. Defaults to false
// on a missing or differently-addressed answer - silence is not consent, and neither is
// consent given for some other address.
export function isDestinationAcknowledged(answers: DecisionAnswer[], destination: string): boolean {
  const id = destinationDecisionId(destination);
  return answers.some((a) => a.id === id && a.choice === DESTINATION_ACK_CHOICE);
}

/**
 * Same pattern as the destination acknowledgement above, for the other case only a human can
 * resolve: OctoPos could not confirm this account's DeFi positions, and the direct on-chain
 * sweep found nothing, but the account holds trustlines the sweep's zero-trustline leniency
 * (positions-gate.ts's `DEFI_POSITIONS_UNCONFIRMED_NO_TRUSTLINES_CODE`) does not cover, because
 * they could in principle be anything. Scoped by the account being closed, not a bare boolean,
 * for the same reason: an answer that did not name the address would let a caller carry the
 * acknowledgement from one account it actually checked to another it never looked at.
 */
export function defiPositionsDecisionId(address: string): string {
  return `defi_positions:${address}`;
}

export const DEFI_POSITIONS_ACK_CHOICE = "no_defi_positions_confirmed_manually";

export function deriveDefiPositionsDecisionPoints(
  address: string,
  needsAcknowledgement: boolean
): DecisionPoint[] {
  if (!needsAcknowledgement) return [];
  return [
    {
      id: defiPositionsDecisionId(address),
      type: "confirmation" as const,
      subject: { kind: "defi_positions", address },
      options: [optionNote(DEFI_POSITIONS_ACK_CHOICE, text("note.defiChecked"))],
      default: "",
      required: true,
    },
  ];
}

/** Scoped to the account being closed, like the acknowledgements above. */
export function issuerSupplyDecisionId(address: string): string {
  return `issuer_supply:${address}`;
}

export const ISSUER_SUPPLY_ACK_CHOICE = "stranding_holders_acknowledged";

export function deriveIssuerSupplyDecisionPoints(
  address: string,
  issuance: IssuanceSummary | null
): DecisionPoint[] {
  if (!issuance) return [];
  return [
    {
      id: issuerSupplyDecisionId(address),
      type: "confirmation" as const,
      subject: { kind: "issuer_supply", address, ...issuance },
      options: [optionNote(ISSUER_SUPPLY_ACK_CHOICE, text("note.issuerSupply"))],
      default: "",
      required: true,
    },
  ];
}

export function isIssuerSupplyAcknowledged(answers: DecisionAnswer[], address: string): boolean {
  const id = issuerSupplyDecisionId(address);
  return answers.some((a) => a.id === id && a.choice === ISSUER_SUPPLY_ACK_CHOICE);
}

/**
 * A DeFi position whose exit cannot be built may be left behind at the merge, but only on an
 * answer that names both the account and the position's contract, so it cannot be replayed for
 * another account or stretched to cover another position.
 */
export function leavePositionDecisionId(address: string, contract: string): string {
  return `defi_leave:${address}:${contract}`;
}

export const LEAVE_POSITION_CHOICE = "leave_position_behind";

export function deriveLeavePositionDecisionPoints(
  address: string,
  leavable: LeavableExitTarget[]
): DecisionPoint[] {
  return leavable.map((target) => ({
    id: leavePositionDecisionId(address, target.contract),
    type: "confirmation" as const,
    subject: carryTexts(target, {
      kind: "defi_position_leave",
      address,
      protocol: target.protocol,
      label: target.label,
      contract: target.contract,
      positionCount: target.positionCount,
      usdValue: target.usdValue,
      code: target.code,
      reason: target.reason,
    }),
    options: [
      optionNote(
        LEAVE_POSITION_CHOICE,
        text("note.leavePosition", {
          count: target.positionCount,
          label: target.label,
          contract: shortContract(target.contract),
          usdValue: target.usdValue,
        })
      ),
    ],
    default: "",
    required: true,
  }));
}

/** The contracts the answers explicitly leave behind for this account. */
export function positionsLeftBehind(answers: DecisionAnswer[], address: string): Set<string> {
  const prefix = `defi_leave:${address}:`;
  const left = new Set<string>();
  for (const a of answers) {
    if (a.choice !== LEAVE_POSITION_CHOICE || !a.id.startsWith(prefix)) continue;
    const contract = a.id.slice(prefix.length);
    if (StrKey.isValidContract(contract)) left.add(contract);
  }
  return left;
}

/** Mirrors `isDestinationAcknowledged`: defaults to false on a missing, malformed, or
 *  differently-addressed answer. */
export function isDefiPositionsAcknowledged(answers: DecisionAnswer[], address: string): boolean {
  const id = defiPositionsDecisionId(address);
  return answers.some((a) => a.id === id && a.choice === DEFI_POSITIONS_ACK_CHOICE);
}

// Stable, URL-safe id for an asset decision: "asset:CODE-ISSUER". The colon in the
// canonical "CODE:ISSUER" asset string is replaced so the id reads cleanly in paths.
export function assetDecisionId(asset: string): string {
  return `asset:${asset.replace(":", "-")}`;
}

/** A Soroban token is identified by its contract; a classic asset never starts with `C`. */
export function isTokenContract(assetOrContract: string): boolean {
  return /^C[A-Z2-7]{55}$/.test(assetOrContract) && StrKey.isValidContract(assetOrContract);
}

// Stable id for a Soroban token decision: "token:C...". Distinct prefix from classic assets so
// the two can never collide or be confused in an answer.
export const TOKEN_DECISION_PREFIX = "token:";
export function tokenDecisionId(contract: string): string {
  return `${TOKEN_DECISION_PREFIX}${contract}`;
}

/** The decision id for either kind of balance, keyed the way dispositions are keyed. */
export function decisionIdFor(assetOrContract: string): string {
  return isTokenContract(assetOrContract)
    ? tokenDecisionId(assetOrContract)
    : assetDecisionId(assetOrContract);
}

/** The choice id that leaves a Soroban token balance with the closed address, on record. */
export const LEAVE_CHOICE = "acknowledge_residue";

/**
 * The Soroban token contracts the answers name. A close round re-reads state without the slow
 * event scan, so every token the caller already decided about is handed to discovery by hand -
 * otherwise a token found by the analysis's scan could go missing from the round that moves it.
 * The ones being left come last, and are read last: a close can go on without their balance.
 */
export function tokenContractsFromAnswers(answers: DecisionAnswer[]): string[] {
  const needed = new Set<string>();
  const left = new Set<string>();
  for (const answer of answers) {
    if (!answer.id.startsWith(TOKEN_DECISION_PREFIX)) continue;
    const contract = answer.id.slice(TOKEN_DECISION_PREFIX.length);
    if (isTokenContract(contract)) (answer.choice === LEAVE_CHOICE ? left : needed).add(contract);
  }
  return [...new Set([...needed, ...left])];
}

/** The tokens the answers leave with the closed address, whether it holds any or not. */
export function tokensLeftBehind(answers: DecisionAnswer[]): Set<string> {
  const named = tokenContractsFromAnswers(answers);
  const dispositions = resolveDispositions(
    answers,
    named.map((c) => ({ id: tokenDecisionId(c), asset: c }))
  );
  return new Set(named.filter((c) => dispositions[c] === "leave"));
}

/** The choice of an answer that only names a token the analysis discovered, so the read looks for
 *  it. It decides nothing, so it never counts as answering the token's disposition. */
export const TOKEN_DISCOVERED_CHOICE = "discovered";

/** Raised when a token's convert answer carries no floor. Caught at the controller boundary. */
export class MissingConversionFloorError extends Error {
  constructor(readonly contract: string) {
    super(
      `Converting the ${contract.slice(0, 4)}…${contract.slice(-4)} token requires the least XLM ` +
        "you were shown it would deliver: provide params.minAmountOut (stroops) on the answer."
    );
    this.name = "MissingConversionFloorError";
  }
}

/** The provider names a convert answer's `params.provider` may name. */
const KNOWN_PROVIDERS = new Set<string>(["soroswap", "xbull", "xoxno"]);

/**
 * Raised when a token's convert answer names a `params.provider` that is present but not one of
 * the recognized values. Mirrors `MissingConversionFloorError`'s pattern exactly: a caller-facing
 * mistake that must refuse the request rather than be silently coerced into a provider the user
 * never named. Distinct from the missing-provider case, which `??` already handles correctly by
 * defaulting to "soroswap" for backward compatibility with answers that predate this feature -
 * this error only fires when the field is present and wrong, e.g. a typo like "xbulll".
 */
export class UnrecognizedConversionProviderError extends Error {
  constructor(
    readonly contract: string,
    readonly provider: string
  ) {
    super(
      `Converting the ${contract.slice(0, 4)}…${contract.slice(-4)} token named an unrecognized ` +
        `provider "${provider}": params.provider must be "soroswap", "xbull" or "xoxno".`
    );
    this.name = "UnrecognizedConversionProviderError";
  }
}

/**
 * The floors the convert answers carry, per token contract: the least XLM (stroops) the user saw
 * the swap deliver. Strict like transfer destinations: without a floor there is no drift to
 * refuse and nothing the browser can hold the built swap to, so the answer is refused rather than
 * defaulted to whatever the market gives at build time.
 */
export function tokenConversionFloors(
  answers: DecisionAnswer[],
  assetsById: { id: string; asset: string }[]
): Record<string, { minAmountOut: string; provider: ConversionProvider }> {
  const assetForId = new Map(assetsById.map((a) => [a.id, a.asset]));
  const dispositions = resolveDispositions(answers, assetsById);
  const floors: Record<string, { minAmountOut: string; provider: ConversionProvider }> = {};
  // Answers are last-wins everywhere else, so a first attempt without a floor must not refuse a
  // request whose later answer carries one.
  const latest = new Map<string, DecisionAnswer>();
  for (const answer of answers) {
    latest.set(answer.id, answer);
  }
  for (const answer of latest.values()) {
    if (answer.choice !== "convert_to_xlm") continue;
    const asset = assetForId.get(answer.id);
    if (asset === undefined || !isTokenContract(asset)) continue;
    if (dispositions[asset] !== "convert") continue;
    const floor = answer.params?.minAmountOut;
    if (typeof floor !== "string" || !/^[1-9]\d*$/.test(floor)) {
      throw new MissingConversionFloorError(asset);
    }
    // No provider on the answer means it predates this feature (or the caller never saw an
    // xBull quote to pin): soroswap is the only provider that existed before, so that is the
    // one the build re-quotes and builds through - never a silent upgrade to a route the user
    // was never shown.
    const rawProvider = answer.params?.provider;
    if (rawProvider !== undefined && !KNOWN_PROVIDERS.has(rawProvider)) {
      throw new UnrecognizedConversionProviderError(asset, rawProvider);
    }
    floors[asset] = { minAmountOut: floor, provider: rawProvider ?? "soroswap" };
  }
  return floors;
}

/** The provider each token convert answer names, for the plan: unlike the floors, never refuses
 *  an answer, since the plan reports what is wrong with it rather than failing. */
export function tokenConversionProviders(
  answers: DecisionAnswer[],
  assetsById: { id: string; asset: string }[]
): Record<string, ConversionProvider> {
  const assetForId = new Map(assetsById.map((a) => [a.id, a.asset]));
  const providers: Record<string, ConversionProvider> = {};
  for (const answer of answers) {
    const asset = assetForId.get(answer.id);
    if (answer.choice !== "convert_to_xlm" || asset === undefined || !isTokenContract(asset)) {
      continue;
    }
    const named = answer.params?.provider;
    providers[asset] = named === "xbull" || named === "xoxno" ? named : "soroswap";
  }
  return providers;
}

/**
 * The floors the convert answers carry for classic assets, in stroops: the least XLM the plan
 * showed the conversion delivering. Optional, so a caller that never saw a quote still builds;
 * when present it must be a positive whole number of stroops, and the build refuses a route
 * that no longer clears it.
 */
export function classicConversionFloors(
  answers: DecisionAnswer[],
  assetsById: { id: string; asset: string }[]
): Record<string, bigint> {
  const assetForId = new Map(assetsById.map((a) => [a.id, a.asset]));
  const dispositions = resolveDispositions(answers, assetsById);
  const latest = new Map<string, DecisionAnswer>();
  for (const answer of answers) latest.set(answer.id, answer);
  const floors: Record<string, bigint> = {};
  for (const answer of latest.values()) {
    if (answer.choice !== "convert_to_xlm") continue;
    const asset = assetForId.get(answer.id);
    if (asset === undefined || isTokenContract(asset) || dispositions[asset] !== "convert")
      continue;
    const floor = answer.params?.minAmountOut;
    if (floor === undefined) continue;
    if (typeof floor !== "string" || !/^[1-9]\d*$/.test(floor)) {
      throw new InvalidConversionFloorError(asset);
    }
    floors[asset] = BigInt(floor);
  }
  return floors;
}

/** Raised when a classic convert answer carries a floor that is not a positive number of stroops. */
export class InvalidConversionFloorError extends Error {
  constructor(readonly asset: string) {
    super(
      `The minimum for converting ${asset.split(":")[0]} must be a positive whole number of ` +
        "stroops in params.minAmountOut."
    );
    this.name = "InvalidConversionFloorError";
  }
}

/** Every Soroban token the close has to decide about, keyed for the decision machinery like an
 *  asset. */
export function tokenAssetsById(
  account: Pick<AccountState, "sorobanTokens">
): { id: string; asset: string }[] {
  return tokensToDecide(account).map((t) => ({
    id: tokenDecisionId(t.contract),
    asset: t.contract,
  }));
}

/** The tokens held, and the ones not held yet that a position's exit will pay out: deciding about
 *  those now keeps the close from stalling on an answer nobody was shown mid-way. */
function tokensToDecide(account: Pick<AccountState, "sorobanTokens">): SorobanTokenBalance[] {
  return (account.sorobanTokens?.tokens ?? []).filter(
    (t) => /^\d+$/.test(t.balance) && (BigInt(t.balance) > 0n || t.sources.includes("positions"))
  );
}

/**
 * The tokens the answers name whose balance this read could not settle. Such a token is in no list
 * the answers are resolved against, so its answer would be dropped and the merge, which no token
 * balance stops, would leave it behind. One the user chose to leave holds nothing up, and neither
 * does one whose balance was read as zero: it has already moved.
 */
export function unreadTokens(
  answers: DecisionAnswer[],
  account: Pick<AccountState, "sorobanTokens">
): string[] {
  const left = tokensLeftBehind(answers);
  const read = account.sorobanTokens;
  return tokenContractsFromAnswers(answers).filter(
    (c) => !left.has(c) && (read === undefined || read.unreadable.includes(c))
  );
}

/** What the plan and the build both say about those tokens. */
export function unreadTokensBlocker(contracts: string[]): PlanBlocker {
  return codedMessage(
    "soroban_token_unreadable",
    text("blocker.tokensUnread", {
      count: contracts.length,
      contracts: contracts.map(shortContract).join(", "),
    })
  );
}

/**
 * Derives the per-token disposition decisions for the Soroban token balances the analysis
 * confirmed. Every held token needs an answer: unlike a classic trustline a Soroban balance does
 * not stop the merge, so without a decision it would simply be left behind - and leaving value
 * behind in silence is the one thing a close must never do. There is no recommended default:
 * converting spends it, transferring moves it, leaving it is a loss the user must own.
 *
 * `convertibility[contract]` says whether a conversion route to XLM exists; without one the
 * convert option is not offered. A token whose symbol or decimals could not be read is not
 * offered conversion either - a swap amount nobody can read is not a decision anyone can make.
 */
/** What the plan shows for a convertible token: the quoted XLM and the floor the swap must clear. */
export interface TokenQuoteSummary {
  amountOut: string;
  minAmountOut: string;
  platform: "aggregator" | "router";
  /** Which provider's quote this is: which one the plan-time race picked. */
  provider: ConversionProvider;
  route: string[];
  /** Only for an `xbull` win: the live route (token addresses, in call order, ending at XLM)
   *  resolved once more at plan time via `resolveXBullPath`, purely so the browser's trust
   *  anchor has something to hold a later `strict_send` call's opaque path indices to before
   *  ever signing it. Absent when the token's winning quote is Soroswap's, or when an xBull
   *  route could not be confirmed live (the plan-time composition falls back rather than ever
   *  offering an unresolved route). */
  resolvedPath?: string[];
  /** The winning quote's price impact in basis points, null when none could be measured: read
   *  from Soroswap's own `priceImpactPct`, derived from a probe quote for xBull and
   *  XOXNO. */
  priceImpactBps: number | null;
  /** Why this conversion is offered but not recommended; empty for an unremarkable quote. */
  flags: TokenQuoteFlag[];
  /** The other provider's usable quote, when both answered: what the winner is compared to. */
  runnerUp?: { provider: ConversionProvider; amountOut: string; minAmountOut: string };
}

/** The convert option's note on a flagged token: why it is not the recommended choice. */
function flaggedConvertNote(flags: TokenQuoteFlag[]): Text {
  if (flags.includes("high_impact")) return text("note.convertHighImpact");
  if (flags.includes("provider_disagreement")) return text("note.convertDisagreement");
  return text("note.convertImpactUnknown");
}

export function deriveTokenDecisionPoints(
  account: Pick<AccountState, "sorobanTokens">,
  quotes: Record<string, TokenQuoteSummary | null | undefined>,
  /** Why each token that has no quote was not quoted, from plan-time quoting. A readable token
   *  missing here was never quoted (it arrives from an exit, so its amount is not known yet). */
  reasons: Readonly<Record<string, TokenUnquotedReason>> = {}
): DecisionPoint[] {
  return tokensToDecide(account).map((t) => {
    const readable = t.symbol !== null && t.decimals !== null;
    const quote = readable ? (quotes[t.contract] ?? null) : null;
    const convertible = quote !== null;
    // A flagged quote is still offered, never recommended: the user may accept it, but only
    // by confirming it (conversion_impact:<contract>), never by default.
    const flagged = quote !== null && quote.flags.length > 0;
    const reason: TokenUnquotedReason | undefined = convertible
      ? undefined
      : !readable
        ? "metadata_unreadable"
        : reasons[t.contract];
    const options = [
      ...(convertible
        ? [
            flagged
              ? optionNote("convert_to_xlm" as const, flaggedConvertNote(quote.flags))
              : { id: "convert_to_xlm" as const, recommended: true },
          ]
        : []),
      optionNote(TRANSFER_CHOICE, text("note.tokenTransfer")),
      optionNote(LEAVE_CHOICE, text("note.tokenLeave")),
    ];
    return {
      id: tokenDecisionId(t.contract),
      type: "asset_disposition" as const,
      subject: {
        kind: "soroban_token",
        contract: t.contract,
        symbol: t.symbol,
        decimals: t.decimals,
        balance: t.balance,
        convertible,
        /** True when the balance is what a position's exit will pay out, not what is held now. */
        arrivesFromExit: BigInt(t.balance) === 0n,
        ...(quote ? { quote } : {}),
        ...(reason ? { reason } : {}),
      },
      options,
      default: convertible && !flagged ? "convert_to_xlm" : TRANSFER_CHOICE,
      required: true,
    };
  });
}

/** Stable id for the confirmation a flagged token conversion needs, scoped to the token. */
export function conversionImpactDecisionId(contract: string): string {
  return `conversion_impact:${contract}`;
}

/** The choice that confirms a flagged conversion. Its answer names the floor it confirms in
 *  `params.minAmountOut`, the same floor the token's convert answer carries. */
export const CONVERSION_IMPACT_ACK_CHOICE = "acknowledged";

/** The plan blocker raised while a flagged conversion is chosen and not confirmed. */
export const CONVERSION_IMPACT_BLOCKER_CODE = "conversion_impact_not_acknowledged";

/**
 * One confirmation per token whose quote is flagged. It is pending only while that token is
 * answered `convert_to_xlm` without a matching confirmation; answering transfer or leave needs
 * none, so it is not `required` on its own.
 */
export function deriveConversionImpactDecisionPoints(
  account: Pick<AccountState, "sorobanTokens">,
  quotes: Record<string, TokenQuoteSummary | null | undefined>
): DecisionPoint[] {
  return (account.sorobanTokens?.tokens ?? []).flatMap((t) => {
    const quote = quotes[t.contract];
    if (!quote || quote.flags.length === 0 || t.symbol === null || t.decimals === null) return [];
    return [
      {
        id: conversionImpactDecisionId(t.contract),
        type: "confirmation" as const,
        subject: {
          kind: "conversion_impact",
          contract: t.contract,
          symbol: t.symbol,
          minAmountOut: quote.minAmountOut,
          priceImpactBps: quote.priceImpactBps,
          flags: quote.flags,
        },
        options: [{ id: CONVERSION_IMPACT_ACK_CHOICE }],
        default: "",
        required: false,
      },
    ];
  });
}

/**
 * Whether a token's convert answer is confirmed: the latest confirmation answer names exactly the
 * floor the latest convert answer carries. A confirmation given for another floor (an earlier
 * quote) confirms nothing, so consent never stretches to a figure the user was not shown.
 */
export function isConversionImpactAcknowledged(
  answers: DecisionAnswer[],
  contract: string
): boolean {
  const latest = new Map<string, DecisionAnswer>();
  for (const answer of answers) latest.set(answer.id, answer);
  const convert = latest.get(tokenDecisionId(contract));
  const ack = latest.get(conversionImpactDecisionId(contract));
  if (convert?.choice !== "convert_to_xlm" || ack?.choice !== CONVERSION_IMPACT_ACK_CHOICE) {
    return false;
  }
  const floor = convert.params?.minAmountOut;
  return typeof floor === "string" && floor.length > 0 && ack.params?.minAmountOut === floor;
}

/** Why converting this token needs confirming, in the words the blocker uses. */
function impactReason(flags: TokenQuoteFlag[]): Text {
  if (flags.includes("high_impact")) return text("impact.high");
  if (flags.includes("provider_disagreement")) return text("impact.disagreement");
  return text("impact.unknown");
}

/**
 * One blocker per token answered `convert_to_xlm` whose quote is flagged and whose answer is not
 * confirmed. The plan's own gate: the build re-quotes and holds the swap to the pinned floor, but
 * does not re-check the confirmation.
 */
export function conversionImpactBlockers(
  account: Pick<AccountState, "sorobanTokens">,
  quotes: Record<string, TokenQuoteSummary | null | undefined>,
  dispositions: Readonly<Record<string, AssetDisposition>>,
  answers: DecisionAnswer[]
): PlanBlocker[] {
  return deriveConversionImpactDecisionPoints(account, quotes)
    .map((dp) => String(dp.subject.contract))
    .filter((c) => dispositions[c] === "convert" && !isConversionImpactAcknowledged(answers, c))
    .map((c) => {
      const t = account.sorobanTokens!.tokens.find((tk) => tk.contract === c)!;
      return codedMessage(
        CONVERSION_IMPACT_BLOCKER_CODE,
        text("blocker.conversionImpact", {
          asset: t.symbol ?? "",
          reason: impactReason(quotes[c]!.flags),
        })
      );
    });
}

// Stable id for a claimable-balance decision: "claim:<balanceId>".
export function claimableBalanceDecisionId(balanceId: string): string {
  return `claim:${balanceId}`;
}

/**
 * What the close will claim into the account's trustlines, summed per asset. XLM and the account's
 * own assets are left out: neither lands in a trustline.
 *
 * The will-it-be-claimed rule is buildPlan's, restated: a currently-claimable balance is
 * claimed unless explicitly forfeited, and one the account cannot claim yet is claimed only on
 * an explicit `add_trustline_then_claim`. Everything downstream that reasons about "the balance
 * this asset will hold after the claims run" - decision derivation, convertibility pricing, the
 * transactions-endpoint gate - shares this so the layers cannot disagree about which assets
 * exist.
 */
export function claimedAmountsPerAsset(
  account: Pick<AccountState, "address" | "trustlines" | "claimableBalances" | "ledgerCloseTime">,
  claimableBalanceSelections: Record<string, ClaimableBalanceSelection>
): Map<string, bigint> {
  const perAsset = new Map<string, bigint>();
  for (const b of account.claimableBalances) {
    if (b.asset === "native" || isIssuedBy(b.asset, account.address)) continue;
    const selection = claimableBalanceSelections[b.id];
    const status = claimStatus(b, account, account.ledgerCloseTime);
    const willClaim =
      status === "claimable"
        ? selection !== "forfeit"
        : status === "needs_trustline" && selection === "add_trustline_then_claim";
    if (!willClaim) continue;
    perAsset.set(b.asset, (perAsset.get(b.asset) ?? 0n) + BigInt(xlmToStroops(b.amount)));
  }
  return perAsset;
}

function authorizationSubjectFor(
  account: AccountState,
  asset: string
): Partial<Pick<Trustline, "authorization" | "clawbackEnabled">> {
  const held = account.trustlines.find((t) => t.asset === asset);
  return held ? { authorization: held.authorization, clawbackEnabled: held.clawbackEnabled } : {};
}

export const ROUTE_LOOKUP_UNAVAILABLE_CODE = "route_lookup_unavailable";

export const DUST_REASON = "dust_below_minimum";

export const PRICE_SOURCE_UNAVAILABLE_TEXT = text("blocker.priceSourceUnavailable");

export const PRICE_SOURCE_UNAVAILABLE = english(PRICE_SOURCE_UNAVAILABLE_TEXT);

// Derives the per-asset disposition decisions the caller must resolve before a close
// can be built. `convertibility[asset]` is the best-effort result of path finding:
// true when a DEX route to XLM exists, false otherwise. Only trustlines holding a
// balance need a decision; empty trustlines are simply removed.
export function deriveDecisionPoints(
  account: AccountState,
  convertibility: Record<string, boolean>,
  /** The caller's claimable-balance answers. A balance being claimed through a *new* trustline
   *  puts an asset in the account that no trustline represents yet, and that asset needs a
   *  disposition like any other - without one the close dead-ends after the claim round, with
   *  the trustline already added and the balance already claimed. */
  claimableBalanceSelections: Record<string, ClaimableBalanceSelection> = {},
  /** Assets whose price source did not answer. They get no decision point: offering "no route,
   *  return to issuer" for an asset nobody could price would present an outage as a market fact. */
  priceSourceUnavailable: ReadonlySet<string> = new Set(),
  /** Assets with a market whose balance would receive nothing once slippage is applied. */
  dustAssets: ReadonlySet<string> = new Set(),
  /** The quote for each convertible asset priced at the amount it will actually move. */
  classicQuotes: Readonly<Record<string, ClassicConversionQuote>> = {}
): DecisionPoint[] {
  // The same dead-end, reached from the other direction: an exit pays an asset into a trustline
  // that is empty today, so neither the balance rule nor the claim rule asks about it, and the
  // round after the exit refuses to build for an answer nobody was shown.
  const arrivingFromExits = assetsArrivingFromExits(account);
  // What each claim will add, summed per asset - the same will-it-be-claimed rule buildPlan
  // uses: a currently-claimable balance is claimed unless explicitly forfeited (claiming is the
  // opt-out default), and one the account cannot claim yet is claimed only when the caller
  // chose to remediate. Keyed by asset so several balances of one asset decide it once, with
  // the total - two decision points sharing an id rendered doubled cards and let one answer
  // satisfy both.
  // And what the pool withdrawals pay in: an empty line a pool fills needs a decision too.
  const claimedPerAsset = addAmounts(
    claimedAmountsPerAsset(account, claimableBalanceSelections),
    poolProceedsPerAsset(account)
  );

  // One entry per asset that will hold a positive balance once the claims run. A trustline
  // with a balance today is decided regardless; a zero-balance line filled by a claim, and a
  // line the plan itself will add, are decided by what arrives - each was previously decided
  // NOWHERE (the arriving branch excluded trusted assets, the trustline branch excluded zero
  // balances), so the close 422'd at round 2 for an answer the caller was never asked for.
  const pendingByAsset = new Map<string, { asset: string; balance: string }>();
  for (const tl of account.trustlines) {
    const arriving = claimedPerAsset.get(tl.asset) ?? 0n;
    const total = BigInt(xlmToStroops(tl.balance)) + arriving;
    if (total > 0n) {
      pendingByAsset.set(tl.asset, { asset: tl.asset, balance: stroopsToFixedXlm(total) });
    }
  }
  for (const [asset, amount] of claimedPerAsset) {
    if (!pendingByAsset.has(asset)) {
      pendingByAsset.set(asset, { asset, balance: stroopsToFixedXlm(amount) });
    }
  }
  for (const asset of arrivingFromExits) {
    if (!pendingByAsset.has(asset)) pendingByAsset.set(asset, { asset, balance: "0" });
  }
  const pending = [...pendingByAsset.values()].filter(
    (tl) => !priceSourceUnavailable.has(tl.asset)
  );

  return pending.map((tl) => {
    const convertible = convertibility[tl.asset] ?? false;
    // Transferring needs no conversion route, so it is offered whether or not the asset is
    // convertible - for an asset with no market it is the only option that does not destroy
    // the balance. It is never the default: it is the one choice that cannot be resolved
    // without an address the caller has to supply.
    const transferOption = optionNote(TRANSFER_CHOICE, text("note.assetTransfer"));
    const options = convertible
      ? [
          { id: "convert_to_xlm", recommended: true },
          optionNote("return_to_issuer", text("note.returnToIssuer")),
          transferOption,
        ]
      : [
          optionNote(
            "return_to_issuer",
            text(dustAssets.has(tl.asset) ? "note.dust" : "note.noRoute")
          ),
          transferOption,
        ];
    return {
      id: assetDecisionId(tl.asset),
      type: "asset_disposition" as const,
      subject: {
        kind: "trustline",
        asset: tl.asset,
        balance: tl.balance,
        convertible,
        ...(!convertible && dustAssets.has(tl.asset) ? { reason: DUST_REASON } : {}),
        ...(convertible && classicQuotes[tl.asset] ? { quote: classicQuotes[tl.asset] } : {}),
        /** True when nothing holds this asset yet and the balance is what an exit will pay in. */
        arrivesFromExit: BigInt(xlmToStroops(tl.balance)) === 0n && arrivingFromExits.has(tl.asset),
        /** Both are absent for an asset the account holds no trustline for yet. */
        ...authorizationSubjectFor(account, tl.asset),
      },
      options,
      default: convertible ? "convert_to_xlm" : "",
      required: true,
    };
  });
}

// Resolves the caller's answers into the `assetDispositions` record that the
// transaction builder consumes (`StepBuildContext.assetDispositions`). Answers whose
// id does not correspond to a known asset are ignored.
export function resolveDispositions(
  answers: DecisionAnswer[],
  assetsById: { id: string; asset: string }[]
): Record<string, AssetDisposition> {
  const assetForId = new Map(assetsById.map((a) => [a.id, a.asset]));
  const out: Record<string, AssetDisposition> = {};
  for (const answer of answers) {
    const asset = assetForId.get(answer.id);
    if (!asset) continue;
    if (answer.choice === "convert_to_xlm") out[asset] = "convert";
    // Only a Soroban token can be left; a trustline with a balance stops the merge, so the
    // classic builder refuses it (an answer, not a default, so it is refused loudly).
    else if (answer.choice === "return_to_issuer" && !isTokenContract(asset)) out[asset] = "issuer";
    else if (answer.choice === TRANSFER_CHOICE) out[asset] = "transfer";
    else if (answer.choice === LEAVE_CHOICE && isTokenContract(asset)) out[asset] = "leave";
  }
  return out;
}

/** The choice id that selects the transfer disposition. */
export const TRANSFER_CHOICE = "transfer_to_account";

/** Raised when a transfer answer carries no usable destination. Caught at the controller
 *  boundary and surfaced as a 422 naming the asset, never defaulted. */
export class MissingTransferDestinationError extends Error {
  constructor(readonly asset: string) {
    super(
      `Choosing to transfer ${asset} requires the account to send it to. ` +
        `Provide params.destination as a G... address on the answer for this asset.`
    );
    this.name = "MissingTransferDestinationError";
  }
}

/** Raised when a transfer answer names a contract (C...) or muxed contract (W...) address. A
 *  transfer here pays an ed25519 account, so the answer is refused by kind, never as "missing". */
export class UnsupportedTransferDestinationError extends Error {
  constructor(
    readonly asset: string,
    readonly kind: UnsupportedAddressKind
  ) {
    super(UNSUPPORTED_ADDRESS_MESSAGES[kind]);
    localized(this, { message: UNSUPPORTED_ADDRESS_TEXTS[kind] });
    this.name = "UnsupportedTransferDestinationError";
  }
}

/** Throws for the first transfer answer that names a contract or muxed contract address. */
export function refuseUnsupportedDestinations(
  unsupported: { asset: string; kind: UnsupportedAddressKind }[]
): void {
  const [first] = unsupported;
  if (first !== undefined) throw new UnsupportedTransferDestinationError(first.asset, first.kind);
}

/**
 * Collects the per-asset destinations that transfer answers carry.
 *
 * Deliberately strict rather than lenient. Everywhere else here an unusable answer falls back to
 * a safe default, but there is no safe default for this one: converting or returning to the
 * issuer both destroy the balance the caller explicitly asked to keep, and silently doing either
 * is the failure mode the "never silently skipped" invariant exists to prevent. So a transfer
 * choice with a missing or malformed destination refuses the whole request instead.
 *
 * Only the shape is checked here - that the address is a well-formed ed25519 public key. Whether
 * the account exists, holds the trustline, and has limit headroom needs live state, so it is
 * validated against the ledger just before building.
 */
export function resolveTransferDestinations(
  answers: DecisionAnswer[],
  assetsById: { id: string; asset: string }[]
): TransferDestinations {
  const { destinations, missing, unsupported } = collectTransferDestinations(answers, assetsById);
  refuseUnsupportedDestinations(unsupported);
  const first = missing[0];
  if (first !== undefined) throw new MissingTransferDestinationError(first);
  return destinations;
}

/**
 * The non-throwing form: every destination that resolved, and every asset whose transfer answer
 * had no usable one.
 *
 * The plan needs this shape. Throwing on the first bad answer there meant one typo suppressed
 * the live-ledger check for every other destination in the same close, so a caller fixed one
 * problem, re-planned, and only then discovered the next.
 *
 * Scoped to the *resolved* disposition, not to any answer that ever said `transfer`. Answers are
 * last-wins, so a caller who selects transfer and then switches the asset to convert leaves a
 * stale transfer answer in the array; keying off that would refuse a perfectly valid
 * convert-only close, or validate a destination nothing is being paid to.
 */
export function collectTransferDestinations(
  answers: DecisionAnswer[],
  assetsById: { id: string; asset: string }[]
): {
  destinations: TransferDestinations;
  missing: string[];
  unsupported: { asset: string; kind: UnsupportedAddressKind }[];
} {
  const assetForId = new Map(assetsById.map((a) => [a.id, a.asset]));
  const dispositions = resolveDispositions(answers, assetsById);
  const destinations: TransferDestinations = {};
  const missing: string[] = [];
  const unsupported = new Map<string, UnsupportedAddressKind>();

  for (const answer of answers) {
    if (answer.choice !== TRANSFER_CHOICE) continue;
    const asset = assetForId.get(answer.id);
    if (asset === undefined) continue;
    if (dispositions[asset] !== "transfer") continue;

    const destination = answer.params?.destination;
    const kind = unsupportedAddressKind(destination);
    if (kind === null) unsupported.delete(asset);
    else unsupported.set(asset, kind);
    if (!destination || !StrKey.isValidEd25519PublicKey(destination)) {
      if (!missing.includes(asset)) missing.push(asset);
      continue;
    }
    destinations[asset] = destination;
  }
  // A later valid answer for the same asset clears an earlier malformed one. Answers are
  // last-wins, so an unsupported kind counts only while it is the asset's final answer.
  return {
    destinations,
    missing: missing.filter((asset) => destinations[asset] === undefined),
    unsupported: [...unsupported].map(([asset, kind]) => ({ asset, kind })),
  };
}

// Derives the per-claimable-balance decision the caller must resolve before a close can
// proceed cleanly. A balance the account can already claim (native, its own asset, or an authorized
// trustline exists) is an opt-out choice, defaulting to "claim" - matching "swap to XLM" defaulting to
// convert. A balance with no trustline forces an explicit choice between adding the trustline
// (then claiming) or forfeiting it - matching "return to issuer" never defaulting.
export function deriveClaimableBalanceDecisionPoints(account: AccountState): DecisionPoint[] {
  const evalEpoch = account.ledgerCloseTime;
  return account.claimableBalances.map((b) => {
    const code = b.asset === "native" ? "XLM" : b.asset.split(":")[0];
    const status = claimStatus(b, account, evalEpoch);
    const currentlyClaimable = status === "claimable";
    const forfeitNote = text("note.forfeit", { amount: b.amount, asset: code });
    const ownPredicate = ownClaimPredicate(b, account.address) ?? {
      type: "unconditional" as const,
    };
    const claimableFrom =
      status === "predicate_blocked" && evalEpoch !== null && evalEpoch !== undefined
        ? claimableFromEpoch(ownPredicate, evalEpoch)
        : null;
    const trustlineShortfall =
      status === "needs_trustline" ? trustlineReserveShortfallStroops(account, 1, 1) : 0n;
    const options =
      status === "claimable"
        ? [{ id: "claim", recommended: true }, optionNote("forfeit", forfeitNote)]
        : status === "needs_trustline" && trustlineShortfall === 0n
          ? [
              optionNote("add_trustline_then_claim", text("note.addTrustline", { asset: code })),
              optionNote("forfeit", forfeitNote),
            ]
          : [
              optionNote(
                "forfeit",
                text("note.forfeitBecause", {
                  reason:
                    status === "needs_trustline"
                      ? trustlineShortfallNote(code, trustlineShortfall)
                      : status === "not_authorized"
                        ? text("claim.notAuthorized", { asset: code })
                        : predicateBlockedNote(evalEpoch, claimableFrom),
                  forfeit: forfeitNote,
                })
              ),
            ];
    return {
      id: claimableBalanceDecisionId(b.id),
      type: "claimable_balance" as const,
      subject: {
        kind: "claimable_balance",
        balanceId: b.id,
        asset: b.asset,
        amount: b.amount,
        currentlyClaimable,
        predicate: ownPredicate,
        claimableFromEpoch: claimableFrom,
      },
      options,
      // No recommended default when the account cannot yet claim: never silently resolved.
      default: currentlyClaimable ? "claim" : "",
      required: true,
    };
  });
}

function ledgerTimeKnown(account: Pick<AccountState, "ledgerCloseTime">): boolean {
  return typeof account.ledgerCloseTime === "number" && Number.isFinite(account.ledgerCloseTime);
}

export const BULK_FORFEIT_DECISION_ID = "claim_bulk:forfeit_unclaimable";
const BULK_FORFEIT_CHOICE = "forfeit_unclaimable";

/**
 * One answer for every balance the account cannot claim now, so a collection of hundreds is not
 * hundreds of identical questions. Optional: it only resolves balances that have no answer of
 * their own, and never a balance that is claimable now.
 */
export function deriveBulkClaimDecisionPoints(account: AccountState): DecisionPoint[] {
  if (!ledgerTimeKnown(account)) return [];
  const blocked = account.claimableBalances.filter(
    (b) => claimStatus(b, account, account.ledgerCloseTime) !== "claimable"
  );
  if (blocked.length < 2) return [];
  return [
    {
      id: BULK_FORFEIT_DECISION_ID,
      type: "choice",
      subject: { kind: "claimable_balance_bulk", count: blocked.length },
      options: [
        optionNote(BULK_FORFEIT_CHOICE, text("note.bulkForfeit", { count: blocked.length })),
      ],
      default: "",
      required: false,
    },
  ];
}

/**
 * The caller's per-balance selections, with the bulk forfeit filling in only the balances that
 * cannot be claimed now and have no answer of their own.
 */
export function resolveClaimSelections(
  answers: DecisionAnswer[],
  account: Pick<AccountState, "address" | "trustlines" | "claimableBalances" | "ledgerCloseTime">
): Record<string, ClaimableBalanceSelection> {
  const selections = resolveClaimableBalanceSelections(
    answers,
    account.claimableBalances.map((b) => b.id)
  );
  if (
    !ledgerTimeKnown(account) ||
    !answers.some((a) => a.id === BULK_FORFEIT_DECISION_ID && a.choice === BULK_FORFEIT_CHOICE)
  ) {
    return selections;
  }
  for (const b of account.claimableBalances) {
    if (selections[b.id] !== undefined) continue;
    if (claimStatus(b, account, account.ledgerCloseTime) !== "claimable")
      selections[b.id] = "forfeit";
  }
  return selections;
}

// Resolves the caller's answers into a `Record<balanceId, ClaimableBalanceSelection>`. Answers
// whose id does not correspond to a known balance, or whose choice is not a recognized
// selection, are ignored.
export function resolveClaimableBalanceSelections(
  answers: DecisionAnswer[],
  balanceIds: string[]
): Record<string, ClaimableBalanceSelection> {
  const known = new Set(balanceIds);
  const out: Record<string, ClaimableBalanceSelection> = {};
  for (const answer of answers) {
    if (!answer.id.startsWith("claim:")) continue;
    const balanceId = answer.id.slice("claim:".length);
    if (!known.has(balanceId)) continue;
    if (
      answer.choice === "claim" ||
      answer.choice === "add_trustline_then_claim" ||
      answer.choice === "forfeit"
    ) {
      out[balanceId] = answer.choice;
    }
  }
  return out;
}
