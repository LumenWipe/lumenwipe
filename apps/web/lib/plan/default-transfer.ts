import type { Network } from "@/config/networks";
import type { AssetConvertibility } from "@/lib/api/plan-adapters";
import { isUsableTransferDestination } from "@/lib/plan/transfer-destination";
import type { AssetDisposition } from "@/types/plan";
import type { DecisionAnswer } from "@lumenwipe/types";
import { dispositionsToDecisions } from "@/lib/api/close-decisions";
import { useDemolishStore, type DefaultTransfer } from "@/store/demolish";

/** What the default transfer is read against: the plan's assets, the answers so far and the
 *  destination as the user has typed and confirmed it. */
export interface DefaultTransferInput {
  network: Network;
  conversions: readonly AssetConvertibility[];
  dispositions: Readonly<Record<string, AssetDisposition>>;
  /** The account being closed. */
  source: string;
  /** The merge destination as typed, which may not be an address yet. */
  destination: string;
  /** The destination the user confirmed is a personal wallet. */
  acknowledgedFor: string | null;
  /** The memo as typed. Any memo marks a destination that credits by memo, such as a custodial
   *  account, which a transfer outside the merge could not reach. */
  memo: string;
  /** Per asset, the destination a check already refused for it: never defaulted there again
   *  until the user asks to check again. */
  refusedFor: Readonly<Record<string, string>>;
}

/**
 * The classic assets with no swap route that default to a transfer to the merge destination:
 * unanswered ones only, never a Soroban token or an asset only an exit pays in, and only for a
 * personal wallet the user confirmed, with no memo, that is neither the account being closed nor
 * the asset's issuer. An exchange the registry lists is never one: a transfer to it carries no
 * deposit memo.
 */
export function defaultTransferAssets(input: DefaultTransferInput): string[] {
  const { destination, network } = input;
  if (!isUsableTransferDestination(destination, network)) return [];
  if (destination === input.source) return [];
  if (input.acknowledgedFor !== destination) return [];
  if (input.memo.trim() !== "") return [];
  return input.conversions
    .filter(
      (c) =>
        !c.token &&
        !c.convertible &&
        c.arrivesFromExit !== true &&
        // Paying an asset to its own issuer burns it, and the plan does not check that
        // transfer, so a merge into the issuer never takes the asset with it by default.
        (c.issuer ?? c.asset.split(":")[1]) !== destination &&
        input.dispositions[c.asset] === undefined &&
        input.refusedFor[c.asset] !== destination
    )
    .map((c) => c.asset);
}

/** A plan blocker as the default check reads it. */
interface CodedBlocker {
  code?: string;
  asset?: string;
  destination?: string;
}

/**
 * Which of the `asked` defaults the plan refused for `destination`, by the blocker's code. The
 * plan's own transfer blockers are the authority: only one naming the asset and that exact
 * destination counts, so a blocker about another asset or address never takes a default back.
 */
export function defaultRefusals(
  blockers: readonly CodedBlocker[],
  destination: string,
  asked: readonly string[]
): Record<string, string> {
  const refused: Record<string, string> = {};
  for (const b of blockers) {
    if (b.asset === undefined || b.destination !== destination || !asked.includes(b.asset))
      continue;
    refused[b.asset] ??= b.code ?? "plan_blocker";
  }
  return refused;
}

/** The defaults as the page's plan asks for them: a transfer answer per defaulted asset, so the
 *  plan's own transfer blockers say whether each destination can receive it. */
export function defaultTransferDecisions(
  defaults: Readonly<Record<string, { destination: string }>>
): DecisionAnswer[] {
  const assets = Object.keys(defaults).sort();
  return dispositionsToDecisions(
    Object.fromEntries(assets.map((asset) => [asset, "transfer" as const])),
    Object.fromEntries(assets.map((asset) => [asset, defaults[asset]!.destination]))
  );
}

/** What changes the page's plan request for the defaults: each asset and its destination. */
export function defaultTransfersKey(
  defaults: Readonly<Record<string, { destination: string }>>
): string {
  return Object.keys(defaults)
    .sort()
    .map((asset) => `${asset}=${defaults[asset]!.destination}`)
    .join(",");
}

/** Settles the pending defaults a plan asked with them answers for: per destination, the ones it
 *  names no transfer problem for pass, and the ones it refuses go back to needing an answer. */
export function settleDefaultsFrom(
  blockers: readonly CodedBlocker[],
  defaults: Readonly<Record<string, DefaultTransfer>>
): void {
  const byDestination = new Map<string, string[]>();
  for (const [asset, d] of Object.entries(defaults)) {
    if (d.check !== "pending") continue;
    byDestination.set(d.destination, [...(byDestination.get(d.destination) ?? []), asset]);
  }
  for (const [destination, asked] of byDestination) {
    const refused = defaultRefusals(blockers, destination, asked);
    useDemolishStore.getState().settleDefaultChecks(
      destination,
      asked.filter((asset) => !(asset in refused)),
      refused
    );
  }
}
