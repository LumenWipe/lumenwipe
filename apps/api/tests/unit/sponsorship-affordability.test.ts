import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { assessSponsorshipAffordability } from "@/lib/stellar/sponsorship-affordability";
import * as sponsorshipModule from "@/lib/stellar/sponsorship";
import type { OwnedEntry, OwnerReserve } from "@/lib/stellar/sponsorship";

afterEach(() => {
  mock.restore();
});

const SPONSOR = "GSPONSOR00000000000000000000000000000000000000000000000AAAA";
const OWNER = "GBOWNER00000000000000000000000000000000000000000000000AAAA";
const OWNER_B = "GBOWNERB0000000000000000000000000000000000000000000000AAAA";
const POOL_ID = "d714bc2e56f74a4a4de2e81284a35b6fe09582f081bf785fc698310895c2d845";

/** One sponsored sub-entry, so the minimum balance today is (2 + 1 - 1) * 0.5 = 1.0. */
const reserve = (balanceLumens: string, rest: Partial<OwnerReserve> = {}): OwnerReserve => ({
  balanceLumens,
  numSubEntries: 1,
  numSponsoring: 0,
  numSponsored: 1,
  sellingLiabilities: "0",
  ...rest,
});

const line = (owner = OWNER): OwnedEntry => ({ kind: "trustline", owner, asset: "USDC:GISSUER" });

/** What the live read answers: the owners that still hold something sponsored. */
function live(
  owners: Record<string, { reserve: OwnerReserve; sponsored: OwnedEntry[] }>
): ReturnType<typeof spyOn> {
  return spyOn(sponsorshipModule, "readSponsoredOwners").mockResolvedValue(
    new Map(Object.entries(owners))
  );
}

const assess = (entries: OwnedEntry[]): ReturnType<typeof assessSponsorshipAffordability> =>
  assessSponsorshipAffordability(SPONSOR, entries, "testnet");

test("assessSponsorshipAffordability › owner with enough spendable balance → entry is revocable", async () => {
  live({ [OWNER]: { reserve: reserve("10.0000000"), sponsored: [line()] } });
  expect(await assess([line()])).toEqual({
    revocable: [line()],
    unaffordableOwners: new Map(),
    unverifiedOwners: [],
  });
});

test("assessSponsorshipAffordability › owner without enough spendable balance → entry is unaffordable with a shortfall", async () => {
  // Nothing to spend above the minimum, and the line needs 0.5 XLM.
  live({ [OWNER]: { reserve: reserve("1.0000000"), sponsored: [line()] } });
  expect(await assess([line()])).toEqual({
    revocable: [],
    unaffordableOwners: new Map([[OWNER, { entries: [line()], shortfallXlm: "0.5000000" }]]),
    unverifiedOwners: [],
  });
});

test("assessSponsorshipAffordability › exactly enough is enough", async () => {
  live({ [OWNER]: { reserve: reserve("1.5000000"), sponsored: [line()] } });
  expect((await assess([line()])).revocable).toEqual([line()]);
});

test("assessSponsorshipAffordability › exactly enough is enough for amounts a double cannot hold", async () => {
  // In doubles, 1.7 - 1.0 - 0.2 is a little under the 0.5 needed.
  live({
    [OWNER]: {
      reserve: reserve("1.7000000", { sellingLiabilities: "0.2000000" }),
      sponsored: [line()],
    },
  });
  expect((await assess([line()])).revocable).toEqual([line()]);
  live({
    [OWNER]: {
      reserve: reserve("1.6999999", { sellingLiabilities: "0.2000000" }),
      sponsored: [line()],
    },
  });
  expect((await assess([line()])).unaffordableOwners.get(OWNER)?.shortfallXlm).toBe("0.0000001");
});

test("assessSponsorshipAffordability › owner with sufficient raw balance but selling liabilities eating the margin → entry is unaffordable", async () => {
  // 1.0 XLM above the minimum, 0.6 of it promised to an open offer: 0.4 is left for the 0.5 needed.
  live({
    [OWNER]: {
      reserve: reserve("2.0000000", { sellingLiabilities: "0.6000000" }),
      sponsored: [line()],
    },
  });
  const result = await assess([line()]);
  expect(result.revocable).toEqual([]);
  expect(result.unaffordableOwners.get(OWNER)?.shortfallXlm).toBe("0.1000000");
});

test("assessSponsorshipAffordability › what the owner sponsors for others counts in its minimum", async () => {
  live({
    [OWNER]: { reserve: reserve("2.0000000", { numSponsoring: 2 }), sponsored: [line()] },
  });
  expect((await assess([line()])).unaffordableOwners.get(OWNER)?.shortfallXlm).toBe("0.5000000");
});

test("assessSponsorshipAffordability › an entry no longer live-sponsored by us → dropped silently, no step, no blocker", async () => {
  live({});
  expect(await assess([line()])).toEqual({
    revocable: [],
    unaffordableOwners: new Map(),
    unverifiedOwners: [],
  });
});

test("assessSponsorshipAffordability › mixed owners → affordable owner's entries revocable, unaffordable owner's entries blocked", async () => {
  live({
    [OWNER]: { reserve: reserve("10.0000000"), sponsored: [line()] },
    [OWNER_B]: { reserve: reserve("1.0000000"), sponsored: [line(OWNER_B)] },
  });
  const result = await assess([line(), line(OWNER_B)]);
  expect(result.revocable).toEqual([line()]);
  expect([...result.unaffordableOwners.keys()]).toEqual([OWNER_B]);
});

test("assessSponsorshipAffordability › an owner that cannot hold all of its entries gets none of them back", async () => {
  // 0.5 XLM above the minimum would hold either one, and the two together need 1.0.
  const entries: OwnedEntry[] = [line(), { kind: "data_entry", owner: OWNER, name: "a" }];
  live({
    [OWNER]: {
      reserve: reserve("1.5000000", { numSubEntries: 2, numSponsored: 2 }),
      sponsored: entries,
    },
  });
  const result = await assess(entries);
  expect(result.revocable).toEqual([]);
  expect(result.unaffordableOwners.get(OWNER)).toEqual({ entries, shortfallXlm: "0.5000000" });
});

test("assessSponsorshipAffordability › a read that fails → every owner reported unverified, never dropped", async () => {
  spyOn(sponsorshipModule, "readSponsoredOwners").mockRejectedValue(new Error("no answer"));
  expect(
    await assess([line(), line(OWNER_B), { kind: "data_entry", owner: OWNER, name: "a" }])
  ).toEqual({
    revocable: [],
    unaffordableOwners: new Map(),
    unverifiedOwners: [OWNER, OWNER_B],
  });
});

test("assessSponsorshipAffordability › with nothing that can be revoked, nothing is read", async () => {
  const read = live({});
  const claimable = [{ kind: "claimable_balance" as const, balanceId: "00aa" }];
  for (const entries of [[], claimable]) {
    expect(await assessSponsorshipAffordability(SPONSOR, entries, "testnet")).toEqual({
      revocable: [],
      unaffordableOwners: new Map(),
      unverifiedOwners: [],
    });
  }
  expect(read).not.toHaveBeenCalled();
});

// A pool share line counts 2 sub-entries and is sponsored for both, so taking it over costs 2 more
// base reserves, 1.0 XLM, over a minimum of (2 + 2 - 2) * 0.5 = 1.0.
const poolLine: OwnedEntry = { kind: "pool_share_trustline", owner: OWNER, poolId: POOL_ID };
const poolLineOwner = (balanceLumens: string): Parameters<typeof live>[0] => ({
  [OWNER]: {
    reserve: reserve(balanceLumens, { numSubEntries: 2, numSponsored: 2 }),
    sponsored: [poolLine],
  },
});

test("assessSponsorshipAffordability › a pool share line is revocable when its owner can hold 2 base reserves of its own", async () => {
  live(poolLineOwner("2.0000000"));
  expect((await assess([poolLine])).revocable).toEqual([poolLine]);
});

test("assessSponsorshipAffordability › a pool share line is unaffordable when its owner can hold only 1 base reserve more", async () => {
  live(poolLineOwner("1.5000000"));
  const result = await assess([poolLine]);
  expect(result.revocable).toEqual([]);
  expect(result.unaffordableOwners.get(OWNER)).toEqual({
    entries: [poolLine],
    shortfallXlm: "0.5000000",
  });
});
