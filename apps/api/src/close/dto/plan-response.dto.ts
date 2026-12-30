import { ApiExtraModels, ApiProperty, ApiPropertyOptional, getSchemaPath } from "@nestjs/swagger";
import type {
  BatchPlanResponse,
  BatchPlanResult,
  ClassicConversionQuote,
  CloseApiStatus,
  DefiProtocol,
  DecisionOption,
  DecisionPoint,
  ExecutionTxBreakdown,
  ExitPayoutEstimate,
  ExitPayoutPart,
  ExitTargetPayout,
  PlanEstimate,
  PlanResponse,
  QuoteInfo,
} from "@lumenwipe/types";
import type { PlannedStep, StepStatus, StepType } from "@lumenwipe/types";

// Documentation-only (see close/dto/close-requests.dto.ts's header comment for why).

const CLOSE_API_STATUSES: CloseApiStatus[] = ["ready", "needs_decisions", "blocked", "complete"];

const STEP_TYPES: StepType[] = [
  "NORMALIZE_SIGNERS",
  "REVOKE_SPONSORSHIP",
  "REMOVE_DATA_ENTRIES",
  "CANCEL_OFFERS",
  "ADD_TRUSTLINE_FOR_CLAIM",
  "CLAIM_BALANCES",
  "EXIT_POSITIONS",
  "HANDLE_ASSETS",
  "REMOVE_TRUSTLINES",
  "CLOSE_ACCOUNT",
  "MERGE",
];

const STEP_STATUSES: StepStatus[] = [
  "pending",
  "signing",
  "submitted",
  "confirmed",
  "failed",
  "skipped",
];

export class PlannedStepDto implements PlannedStep {
  @ApiProperty({ description: "Position in the plan's step list, from 0." })
  index!: number;

  @ApiProperty({ enum: STEP_TYPES })
  type!: StepType;

  @ApiProperty({ description: "Short, human-readable title for display." })
  title!: string;

  @ApiProperty({ description: "Longer, human-readable description for display." })
  description!: string;

  @ApiProperty({ description: "Number of operations this step's transaction will contain." })
  operationCount!: number;

  @ApiProperty({
    description:
      "Estimated fee in XLM, before the step actually builds/submits. A Soroban step (a token " +
      "move or a DeFi exit) includes its resource fee: from simulation for an exit's first " +
      "transaction when the plan simulated it, otherwise a per-transaction bound.",
    example: "0.0000100",
  })
  estimatedFeeLumens!: string;

  @ApiProperty({
    description: "Populated lazily at execution time - null until the step is actually built.",
    type: "string",
    nullable: true,
  })
  txXdr!: string | null;

  @ApiProperty({ enum: STEP_STATUSES })
  status!: StepStatus;

  @ApiProperty({
    description: "Populated once submitted - null before then.",
    type: "string",
    nullable: true,
  })
  txHash!: string | null;

  @ApiProperty({
    description: "Populated only if the step failed - null otherwise.",
    type: "string",
    nullable: true,
  })
  error!: string | null;

  @ApiPropertyOptional({
    description:
      'What the user\'s own account paid for this step, once confirmed - exactly "0" when a ' +
      "dedicated sponsor account covered the fee-bump instead. Absent until the step confirms.",
  })
  actualFeeLumens?: string;

  @ApiPropertyOptional({ description: "For HANDLE_ASSETS steps: the affected asset." })
  affectedAsset?: string;

  @ApiPropertyOptional({ description: "For EXIT_POSITIONS steps: the pool, pair, or vault left." })
  affectedContract?: string;

  @ApiPropertyOptional({
    description:
      "Set when no DEX path exists and the user confirmed sending to the issuer instead.",
  })
  fallbackToIssuer?: boolean;
}

export class QuoteInfoDto implements QuoteInfo {
  @ApiProperty({ description: "Estimated amount received.", example: "42.5000000" })
  estimatedReceive!: string;

  @ApiProperty({
    description: "Intermediate assets the route swaps through, in order.",
    type: [String],
  })
  path!: string[];

  @ApiProperty({ enum: ["soroswap", "sdex"] })
  source!: "soroswap" | "sdex";

  @ApiProperty({ description: "The ledger this quote is no longer valid past." })
  expiresAtLedger!: number;
}

export class DecisionOptionDto implements DecisionOption {
  @ApiProperty({
    description:
      'One of a decision-type-specific set, e.g. "convert_to_xlm" | "return_to_issuer" | "transfer_to_account" | "acknowledged".',
  })
  id!: string;

  @ApiPropertyOptional({ description: "Whether this is the option the plan recommends." })
  recommended?: boolean;

  @ApiPropertyOptional({ type: QuoteInfoDto })
  quote?: QuoteInfo;

  @ApiPropertyOptional({ description: "Plain-language note about this option." })
  note?: string;
}

export class ClassicConversionQuoteDto implements ClassicConversionQuote {
  @ApiProperty({
    description:
      "Stroops of XLM the route is expected to deliver for the balance the step will move.",
    example: "425000000",
  })
  estimatedReceive!: string;

  @ApiProperty({
    description: "The least XLM, in stroops, the route may deliver once slippage is applied.",
    example: "422875000",
  })
  minAmountOut!: string;
}

@ApiExtraModels(ClassicConversionQuoteDto)
export class DecisionPointDto implements DecisionPoint {
  @ApiProperty({ description: 'Stable id, e.g. "asset:USDC-GISSUER...".' })
  id!: string;

  @ApiProperty({ enum: ["asset_disposition", "confirmation", "choice", "claimable_balance"] })
  type!: "asset_disposition" | "confirmation" | "choice" | "claimable_balance";

  @ApiProperty({
    description:
      "The subject of this decision - shape depends on `type` (e.g. an asset code/issuer/balance " +
      "for asset_disposition, a claimable balance id for claimable_balance). Freeform by design: " +
      "there is one decision-point contract per `type`, not one global shape. A convertible " +
      "classic asset's subject carries `quote` (ClassicConversionQuoteDto): display data, absent " +
      "when no route exists or the balance is one a position's exit has yet to pay in. A " +
      "convertible Soroban token's subject carries `quote` with `amountOut`, `minAmountOut`, " +
      "`provider`, `priceImpactBps` (null when it could not be measured), `flags` (`high_impact` " +
      "above 5%, `impact_unknown`, `provider_disagreement` above 10%) and, when two or more providers " +
      "answered, `runnerUp`. A flagged conversion is offered but not recommended, and converting " +
      "needs the `conversion_impact:<contract>` confirmation, answered `acknowledged` with the " +
      "same `params.minAmountOut` as the convert answer. A token with no quote carries `reason`: " +
      "`quote_limit`, `provider_unavailable` (analyze again), `no_route` or `metadata_unreadable`.",
    type: "object",
    additionalProperties: true,
  })
  subject!: Record<string, unknown>;

  @ApiProperty({ type: [DecisionOptionDto] })
  options!: DecisionOption[];

  @ApiProperty({
    description:
      "The recommended option id, advisory only: nothing is applied for an unanswered decision, " +
      "which `close/transactions` refuses with `needs_decisions`. An asset with no swap route " +
      "carries an empty default; a convertible asset defaults to `convert_to_xlm`. No decision " +
      "ever recommends returning an asset to its issuer.",
  })
  default!: string;

  @ApiProperty({ description: "Whether an answer is mandatory before the plan can proceed." })
  required!: boolean;
}

export class ExecutionTxBreakdownDto implements ExecutionTxBreakdown {
  @ApiProperty({ description: "Position among the transactions this plan will take to execute." })
  order!: number;

  @ApiProperty({ enum: STEP_TYPES, isArray: true })
  covers!: StepType[];

  @ApiPropertyOptional({
    description: "Why this transaction is split from the previous one, when it is.",
    enum: ["op_batch", "defi_dependency"],
  })
  reason?: "op_batch" | "defi_dependency";
}

export class PlanResponseBlockerDto {
  @ApiProperty({ description: "Stable machine-readable code for this blocker." })
  code!: string;

  @ApiProperty({ description: "Plain-language explanation." })
  message!: string;

  @ApiPropertyOptional({ description: "A docs link with more detail." })
  helpUrl?: string;

  @ApiPropertyOptional({
    description:
      "For a transfer destination's blocker: the asset whose transfer it is about, as CODE:ISSUER or a token contract id.",
  })
  asset?: string;

  @ApiPropertyOptional({
    description: "For a transfer destination's blocker: the destination it is about.",
  })
  destination?: string;
}

class PlanFeePartsDto {
  @ApiProperty({ description: "The base fee of every classic operation, in stroops." })
  classicStroops!: string;

  @ApiProperty({
    description:
      "Soroban transactions the plan simulated (the first transaction of each DeFi exit it " +
      "could build): each assembled envelope's total fee, the most the network may charge it, " +
      "in stroops.",
  })
  sorobanSimulatedStroops!: string;

  @ApiProperty({
    description:
      "Soroban transactions the plan did not simulate, at a per-transaction bound that leans " +
      "high, in stroops: 1,000,000 for a token swap or a token not decided yet, 100,000 for a " +
      "token transfer and for each DeFi exit transaction without a simulation.",
  })
  sorobanBoundStroops!: string;
}

const EXIT_PROTOCOLS: DefiProtocol[] = ["blend", "aquarius", "soroswap", "phoenix", "fxdao"];

class ExitPayoutPartDto implements ExitPayoutPart {
  @ApiProperty({ description: '"native" or "CODE:ISSUER".', example: "native" })
  asset!: string;

  @ApiProperty({
    description:
      "What the exit pays in of this asset, net of what it spends, in stroops; negative when it " +
      "spends more than it pays in.",
    example: "57213000",
  })
  stroops!: string;
}

class ExitTargetPayoutDto implements ExitTargetPayout {
  @ApiProperty({ enum: EXIT_PROTOCOLS })
  protocol!: DefiProtocol;

  @ApiProperty({ description: "The pool, market, or vault contract the exit leaves." })
  contract!: string;

  @ApiProperty({
    type: [ExitPayoutPartDto],
    nullable: true,
    description:
      "The least the exit pays in per asset: an LP withdrawal's minimum-received floors, a " +
      "lending withdrawal's live balance, less every repay. Null when the plan could not work it " +
      "out: the exit is blocked or was not checked, or a step's proceeds are only known once it " +
      "runs.",
  })
  parts!: ExitPayoutPart[] | null;
}

@ApiExtraModels(ClassicConversionQuoteDto)
class ExitPayoutEstimateDto implements ExitPayoutEstimate {
  @ApiProperty({
    type: [ExitTargetPayoutDto],
    description: "Every exit target the close would run.",
  })
  targets!: ExitTargetPayout[];

  @ApiProperty({
    description:
      "Keyed by classic asset (CODE:ISSUER) an exit pays in or spends, when it has a route to " +
      "XLM: the swap quote for the amount the account will hold once every exit has run. " +
      "Display only; a convert answer's floor comes from the decision point's own quote.",
    type: "object",
    additionalProperties: { $ref: getSchemaPath(ClassicConversionQuoteDto) },
  })
  quotes!: Record<string, ClassicConversionQuote>;
}

class PlanEstimateDto implements PlanEstimate {
  @ApiProperty({
    description:
      "Estimated total fee across every transaction, in stroops: the sum of the steps' fees " +
      "and of `feeParts`, Soroban resource fees included.",
  })
  feeStroops!: string;

  @ApiProperty({ description: "Estimated XLM freed by removing subentries, in XLM." })
  freedReserveXlm!: string;

  @ApiProperty({
    type: PlanFeePartsDto,
    description: "How each part of `feeStroops` is known.",
  })
  feeParts!: PlanEstimate["feeParts"];

  @ApiPropertyOptional({
    type: ExitPayoutEstimateDto,
    description:
      "What exiting the account's DeFi positions is expected to pay in. Display only: it feeds " +
      "no decision, floor or transaction.",
  })
  exitPayouts?: ExitPayoutEstimate;
}

class PlanExecutionDto {
  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      "Expected number of transactions this close will take, counted with the same splitter the builder packs them with. Null when it cannot be known yet (the plan has a DeFi exit, a held token has no decision, or no destination was given); `transactions` is then empty.",
  })
  estimatedTransactionCount!: number | null;

  @ApiProperty({ type: [ExecutionTxBreakdownDto] })
  transactions!: ExecutionTxBreakdown[];
}

export class PlanResponseDto implements PlanResponse {
  @ApiProperty({
    description:
      "Deterministic hash of this plan's content - unchanged inputs yield the same hash.",
  })
  planHash!: string;

  @ApiProperty({ enum: CLOSE_API_STATUSES })
  status!: CloseApiStatus;

  @ApiProperty({ type: [PlannedStepDto] })
  steps!: unknown[];

  @ApiProperty({ type: [DecisionPointDto] })
  decisionPoints!: DecisionPoint[];

  @ApiProperty({ type: [PlanResponseBlockerDto] })
  blockers!: { code: string; message: string; helpUrl?: string }[];

  @ApiProperty({ type: PlanEstimateDto })
  estimate!: PlanEstimate;

  @ApiProperty({ type: PlanExecutionDto })
  execution!: { estimatedTransactionCount: number | null; transactions: ExecutionTxBreakdown[] };
}

export class BatchPlanResultDto implements BatchPlanResult {
  @ApiProperty({ description: "The account this result is for." })
  address!: string;

  @ApiProperty({
    description:
      "This address's plan, in the same shape close/plan returns. An address that could not " +
      'be read or planned safely comes back with status "blocked" and the failure as its own ' +
      "blocker, rather than failing the whole batch.",
    type: PlanResponseDto,
  })
  plan!: PlanResponse;
}

export class BatchPlanResponseDto implements BatchPlanResponse {
  @ApiProperty({
    description: "One result per requested address, in the same order as the request.",
    type: [BatchPlanResultDto],
  })
  results!: BatchPlanResult[];
}
