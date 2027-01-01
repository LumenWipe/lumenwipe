import type { Network } from "@/config/networks";
import { BASE_RESERVE_XLM } from "@/config/constants";
import {
  readSponsoredOwners,
  RESERVES_PER_ENTRY,
  type OwnedEntry,
  type SponsoredOwner,
} from "@/lib/stellar/sponsorship";
import type { SponsoredEntry } from "@lumenwipe/types";

export interface SponsorshipAffordability {
  /** Entries confirmed still live-sponsored by the caller and whose owner can absorb the
   *  shifted reserve. Safe to build a REVOKE_SPONSORSHIP op for. */
  revocable: SponsoredEntry[];
  /** owner address -> the entries this owner cannot yet absorb, plus how much more XLM
   *  the owner needs. Never includes claimable_balance entries (excluded by callers -
   *  see the CAP-33 note in tx-builder/index.ts). */
  unaffordableOwners: Map<string, { entries: SponsoredEntry[]; shortfallXlm: string }>;
  /** Owners whose live state could not be read, so neither the sponsorship nor the reserve could
   *  be checked. Never dropped: the account may still sponsor their entries, which would fail
   *  the merge with ACCOUNT_MERGE_IS_SPONSOR. */
  unverifiedOwners: string[];
}

/**
 * Reads the live sponsorship and reserve state of every owner again and decides, per owner,
 * whether revoking every entry this account still sponsors for them leaves the owner at or
 * above its minimum balance. Doubles as the "live re-read before build" check: an entry no
 * longer live-sponsored by `address` (resolved by someone else, or the owner vanished) is
 * silently dropped from both `revocable` and `unaffordableOwners` - it needs no operation. When
 * the read fails, every owner is reported in `unverifiedOwners` instead, never dropped.
 *
 * Decision granularity is per owner, not per entry: an owner's entries are all-revocable or
 * all-blocked together, based on the owner's TOTAL shifted reserve, so a build never leaves
 * one owner half-resolved. Excludes claimable_balance entries entirely - callers must filter
 * those out before calling (see the CAP-33 note in tx-builder/index.ts for why).
 */
export async function assessSponsorshipAffordability(
  address: string,
  entries: SponsoredEntry[],
  network: Network
): Promise<SponsorshipAffordability> {
  const owned = entries.filter((e): e is OwnedEntry => e.kind !== "claimable_balance");
  const revocable: SponsoredEntry[] = [];
  const unaffordableOwners: SponsorshipAffordability["unaffordableOwners"] = new Map();
  if (owned.length === 0) return { revocable, unaffordableOwners, unverifiedOwners: [] };

  let live: Map<string, SponsoredOwner>;
  try {
    live = await readSponsoredOwners(address, owned, network);
  } catch {
    // Unknown, not "nothing to revoke": the caller blocks on it rather than guess.
    const unverifiedOwners = [...new Set(owned.map((entry) => entry.owner))];
    return { revocable, unaffordableOwners, unverifiedOwners };
  }

  for (const [owner, { reserve, sponsored }] of live) {
    const totalMult = sponsored.reduce((sum, e) => sum + RESERVES_PER_ENTRY[e.kind], 0);
    const currentMinBalance =
      (2 + reserve.numSubEntries + reserve.numSponsoring - reserve.numSponsored) * BASE_RESERVE_XLM;
    const availableBalance =
      Number(reserve.balanceLumens) - currentMinBalance - Number(reserve.sellingLiabilities);
    const neededXlm = totalMult * BASE_RESERVE_XLM;

    if (availableBalance >= neededXlm) {
      revocable.push(...sponsored);
    } else {
      unaffordableOwners.set(owner, {
        entries: sponsored,
        shortfallXlm: (neededXlm - availableBalance).toFixed(7),
      });
    }
  }

  return { revocable, unaffordableOwners, unverifiedOwners: [] };
}
