import type { Network } from "@/config/networks";
import type { AssetConvertibility } from "@/lib/api/plan-adapters";
import { isUsableTransferDestination } from "@/lib/plan/transfer-destination";
import type { AssetDisposition } from "@/types/plan";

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
 * personal wallet the user confirmed, with no memo, that is not the account being closed. An
 * exchange the registry lists is never one: a transfer to it carries no deposit memo.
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
