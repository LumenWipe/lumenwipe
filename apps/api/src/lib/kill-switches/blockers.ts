import type { AccountState, ErrorCode } from "@lumenwipe/types";
import type { KillSwitches } from "@/config/kill-switches";
import {
  claimTrustlineCostStroops,
  closeFeeShortText,
  exitRoundsFeeStroops,
  laterOwnFeesStroops,
  ownFeeShortfallStroops,
  tokenRoundsAhead,
  tokenRoundsFeeStroops,
} from "@/lib/stellar/claim-reserve";
import { stroopsToFixedXlm } from "@/lib/utils/amounts";
import { groupExitTargets, PROTOCOL_LABEL, shortContract } from "@/lib/defi-exits/plan-exits";
import { isTokenContract } from "@/lib/close-api/decisions";
import { projectClassicFees } from "@/lib/close-api/sponsored-fees";
import { english, localized, text, type Text } from "@/i18n/text";

export type ConversionProvider = "soroswap" | "xbull" | "xoxno";

export interface KillSwitchBlocker {
  code: ErrorCode;
  message: string;
  /** What `/close/transactions` answers with when it refuses on this blocker. */
  status: 422 | 503;
}

export interface KillSwitchContext {
  viaMediator: boolean;
  dispositions: Readonly<Record<string, string>>;
  /** Per token answered convert, the provider whose quote the answer accepted. Unnamed is Soroswap,
   *  the provider the build re-quotes through for such an answer. */
  conversionProviders: Readonly<Record<string, ConversionProvider>>;
  /** Per claimable balance, the answer the close claims it by. */
  claimableBalanceSelections: Readonly<Record<string, string>>;
}

function switchBlocker(code: ErrorCode, message: Text, status: 422 | 503): KillSwitchBlocker {
  return localized({ code, message: english(message), status }, { message });
}

function forwardBlocker(switches: KillSwitches): KillSwitchBlocker | null {
  if (!switches.mediatorConfigured) {
    return switchBlocker("mediator_not_configured", text("blocker.relayMissing"), 503);
  }
  if (!switches.mediatorForward) {
    return switchBlocker("exchange_forward_paused", text("blocker.forwardPaused"), 503);
  }
  return null;
}

function exitBlockers(state: AccountState, switches: KillSwitches): KillSwitchBlocker[] {
  if (switches.pausedExits.size === 0) return [];
  return groupExitTargets(state.defiPositions.positions)
    .filter((target) => switches.pausedExits.has(target.protocol))
    .map((target) => {
      const message = text("blocker.exitPaused", {
        protocol: PROTOCOL_LABEL[target.protocol],
        count: target.positions.length,
        contract: shortContract(target.contract),
      });
      return switchBlocker("defi_exit_paused", message, 503);
    });
}

function conversionBlockers(
  state: AccountState,
  switches: KillSwitches,
  ctx: KillSwitchContext
): KillSwitchBlocker[] {
  const on: Record<ConversionProvider, boolean> = {
    soroswap: switches.sorobanConversion,
    xbull: switches.xbullConversion,
    xoxno: switches.xoxnoConversion,
  };
  return Object.entries(ctx.dispositions)
    .filter(
      ([asset, disposition]) =>
        disposition === "convert" &&
        isTokenContract(asset) &&
        !on[ctx.conversionProviders[asset] ?? "soroswap"]
    )
    .map(([contract]) => {
      const symbol = state.sorobanTokens?.tokens.find((t) => t.contract === contract)?.symbol;
      const asset = symbol ?? text("token.the", { contract: shortContract(contract) });
      return switchBlocker(
        "soroban_token_conversion_unavailable",
        text("blocker.conversionPaused", { asset }),
        422
      );
    });
}

function sponsorshipBlocker(
  state: AccountState,
  switches: KillSwitches,
  ctx: KillSwitchContext
): KillSwitchBlocker | null {
  const sorobanRounds =
    2 * state.defiPositions.positions.length + tokenRoundsAhead(state, ctx.dispositions);
  // With Soroban rounds ahead no sponsor could pay anyway, and the fee shortfall says so itself.
  if (sorobanRounds > 0) return null;
  if (switches.feeSponsorConfigured && switches.feeSponsorship) {
    const projected = projectClassicFees(
      state,
      ctx.dispositions,
      ctx.claimableBalanceSelections,
      ctx.viaMediator,
      true
    );
    if (!projected.closeRoundRefused || projected.shortStroops <= 0n) return null;
    return switchBlocker("close_fee_balance_short", closeFeeShortText(projected.shortStroops), 422);
  }
  const short = ownFeeShortfallStroops(
    state,
    laterOwnFeesStroops(
      state,
      exitRoundsFeeStroops(2 * state.defiPositions.positions.length) +
        tokenRoundsFeeStroops(state, ctx.dispositions),
      ctx.viaMediator
    ) + claimTrustlineCostStroops(state, ctx.claimableBalanceSelections)
  );
  if (short <= 0n) return null;
  if (!switches.feeSponsorConfigured) {
    return switchBlocker("close_fee_balance_short", closeFeeShortText(short), 422);
  }
  return switchBlocker(
    "fee_sponsorship_paused",
    text("blocker.feeSponsorshipPaused", { xlm: stroopsToFixedXlm(short) }),
    503
  );
}

/**
 * What the switched-off paths stop for this close. The one source of these blockers for both the
 * plan and the build, so the two can never disagree about a paused path.
 */
export function killSwitchBlockers(
  state: AccountState,
  switches: KillSwitches,
  ctx: KillSwitchContext
): KillSwitchBlocker[] {
  const forward = ctx.viaMediator ? forwardBlocker(switches) : null;
  const sponsorship = sponsorshipBlocker(state, switches, ctx);
  return [
    ...(forward ? [forward] : []),
    ...exitBlockers(state, switches),
    ...conversionBlockers(state, switches, ctx),
    ...(sponsorship ? [sponsorship] : []),
  ];
}
