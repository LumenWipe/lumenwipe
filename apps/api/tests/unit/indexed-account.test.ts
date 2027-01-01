import { expect, test } from "bun:test";
import { Asset, Keypair, xdr } from "@stellar/stellar-sdk";
import { runBuildingNothing } from "@/common/request-context";
import { REQUEST_DEADLINE_MS } from "@/config/constants";
import type { ResolveDefiPositionsDeps } from "@/lib/defi-positions/resolve-defi-positions";
import { readAccountStateFrom, type AccountReadOptions } from "@/lib/stellar/account-state";
import type { HorizonDeps } from "@/lib/stellar/horizon-http";
import { pinnedHorizonSource } from "@/lib/stellar/provider-failover";
import {
  ACCOUNT_INDEX_RESERVE_MS,
  defaultAccountIndex,
  readIndexedAccount,
  type AccountIndex,
} from "@/lib/stellar/indexed-account";
import { poolShareTrustlineKey } from "@/lib/stellar/live-ledger";
import { UpstreamError } from "@/lib/stellar/upstream-client";
import { AccountNotFoundError } from "@/lib/utils/errors";
import { inRequestContext } from "../support/request-context";
import { fakeFetch } from "../support/fetch";
import { fakeProviders, hang, type FakeAnswer } from "./fixtures/fake-providers";
import { OFFLINE_SOROBAN_TOKENS } from "./fixtures/fake-soroban-tokens";
import { virtualTime } from "./fixtures/virtual-time";

const ADDRESS = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();
const COSIGNER = Keypair.random();
const SPONSOR = Keypair.random();
const POOL = "d714bc2e56f74a4a4de2e81284a35b6fe09582f081bf785fc698310895c2d845";
const USD = new Asset("USD", ISSUER);
const LEDGER = 500;
const accountId = Keypair.fromPublicKey(ADDRESS).xdrAccountId();

type Entry = { key: xdr.LedgerKey; value: xdr.LedgerEntryData; ext?: xdr.LedgerEntryExt };

function trustline(key: xdr.LedgerKey, over: { flags?: number; buying?: bigint } = {}): Entry {
  if (key.type !== "trustline") throw new Error("not a trustline key");
  const value = new xdr.TrustLineEntry({
    accountId,
    asset: key.trustLine.asset,
    balance: 12_345_678n,
    limit: 100_000_000n,
    flags: over.flags ?? 1,
    ext: xdr.TrustLineEntryExt.v1(
      new xdr.TrustLineEntryV1({
        liabilities: new xdr.Liabilities({ buying: over.buying ?? 0n, selling: 0n }),
        ext: xdr.TrustLineEntryV1Ext.v0(),
      })
    ),
  });
  return { key, value: xdr.LedgerEntryData.trustline(value) };
}

const assetLine = (asset: Asset, over?: { flags?: number; buying?: bigint }): Entry =>
  trustline(
    xdr.LedgerKey.trustline(
      new xdr.LedgerKeyTrustLine({ accountId, asset: asset.toTrustLineXDRObject() })
    ),
    over
  );
const poolLine = (): Entry => trustline(poolShareTrustlineKey(ADDRESS, POOL));

function offer(id: number): Entry {
  return {
    key: xdr.LedgerKey.offer(new xdr.LedgerKeyOffer({ sellerId: accountId, offerId: BigInt(id) })),
    value: xdr.LedgerEntryData.offer(
      new xdr.OfferEntry({
        sellerId: accountId,
        offerId: BigInt(id),
        selling: USD.toXDRObject(),
        buying: Asset.native().toXDRObject(),
        amount: 5_000_000n,
        price: new xdr.Price({ n: 2, d: 3 }),
        flags: 0,
        ext: xdr.OfferEntryExt.v0(),
      })
    ),
  };
}

interface Own {
  subEntries: number;
  flags?: number;
  sponsoring?: number;
  cosigner?: boolean;
  sponsored?: boolean;
}

function own({ subEntries, flags = 0, sponsoring = 0, cosigner, sponsored }: Own): Entry {
  const value = new xdr.AccountEntry({
    accountId,
    balance: 1_000_000_001n,
    seqNum: 42n,
    numSubEntries: subEntries,
    inflationDest: null,
    flags,
    homeDomain: "",
    thresholds: xdr.Thresholds.fromXdrObject(Buffer.from([1, 0, 2, 3])),
    signers: cosigner
      ? [
          new xdr.Signer({
            key: xdr.SignerKey.signerKeyTypeEd25519(COSIGNER.rawPublicKey()),
            weight: 5,
          }),
        ]
      : [],
    ext: xdr.AccountEntryExt.v1(
      new xdr.AccountEntryExtensionV1({
        liabilities: new xdr.Liabilities({ buying: 0n, selling: 0n }),
        ext: xdr.AccountEntryExtensionV1Ext.v2(
          new xdr.AccountEntryExtensionV2({
            numSponsored: 0,
            numSponsoring: sponsoring,
            signerSponsoringIDs: cosigner ? [null] : [],
            ext: xdr.AccountEntryExtensionV2Ext.v0(),
          })
        ),
      })
    ),
  });
  return {
    key: xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId })),
    value: xdr.LedgerEntryData.account(value),
    ext: sponsored
      ? xdr.LedgerEntryExt.v1(
          new xdr.LedgerEntryExtensionV1({
            sponsoringId: SPONSOR.xdrAccountId(),
            ext: xdr.LedgerEntryExtensionV1Ext.v0(),
          })
        )
      : undefined,
  };
}

/** As StellarIndex answers it: an empty list is left out. */
const listing = (trustlines: string[], offers: number[] = []) => ({
  account_id: ADDRESS,
  exists: true,
  ...(trustlines.length > 0 && {
    trustlines: trustlines.map((asset) => ({ asset, balance: "999", flags: 0 })),
  }),
  ...(offers.length > 0 && {
    offers: offers.map((offer_id) => ({ offer_id, amount: "999", price_n: 1, price_d: 1 })),
  }),
});

function index(
  data: unknown,
  held: Entry[],
  over: { status?: number; ledgerOf?: (call: number) => number; noExt?: boolean } = {}
): AccountIndex & { calls: number } {
  const byKey = new Map(held.map((e) => [e.key.toXDR("base64"), e]));
  const state = {
    calls: 0,
    indexer: {
      baseUrl: "https://index.test/v1",
      apiKey: "synthetic",
      fetch: fakeFetch(
        async () => new Response(JSON.stringify({ data }), { status: over.status ?? 200 })
      ),
    },
    ledger: async () => ({
      async _getLedgerEntries(...keys: xdr.LedgerKey[]) {
        const call = state.calls++;
        return {
          latestLedger: over.ledgerOf?.(call) ?? LEDGER,
          entries: keys.flatMap((key) => {
            const entry = byKey.get(key.toXDR("base64"));
            if (!entry) return [];
            const ext = entry.ext ?? xdr.LedgerEntryExt.v0();
            return [
              {
                key: key.toXDR("base64"),
                xdr: entry.value.toXDR("base64"),
                ...(over.noExt ? {} : { extXdr: ext.toXDR("base64") }),
              },
            ];
          }),
        };
      },
    }),
  };
  return state;
}

const USD_LISTED = `USD-${ISSUER}`;
const refused = (data: unknown, held: Entry[], over?: Parameters<typeof index>[2]) =>
  expect(readIndexedAccount(ADDRESS, index(data, held, over))).rejects.toMatchObject({
    name: "UpstreamError",
    kind: "unavailable",
  });

test("a list the ledger proves complete reads as Horizon would report it, with the ledger's values", async () => {
  const { account, openOffers, ledger } = await readIndexedAccount(
    ADDRESS,
    index(listing([USD_LISTED, `pool:${POOL}`], [7]), [
      own({ subEntries: 5, flags: 4, sponsoring: 1, cosigner: true, sponsored: true }),
      assetLine(USD, { flags: 2 | 4, buying: 3n }),
      poolLine(),
      offer(7),
    ])
  );
  expect(ledger).toBe(LEDGER);
  expect(account).toEqual({
    sequence: "42",
    subentry_count: 5,
    thresholds: { low_threshold: 0, med_threshold: 2, high_threshold: 3 },
    signers: [
      { key: COSIGNER.publicKey(), weight: 5, type: "ed25519_public_key" },
      { key: ADDRESS, weight: 1, type: "ed25519_public_key" },
    ],
    balances: [
      {
        asset_type: "credit_alphanum4",
        asset_code: "USD",
        asset_issuer: ISSUER,
        balance: "1.2345678",
        limit: "10.0000000",
        buying_liabilities: "0.0000003",
        is_authorized: false,
        is_authorized_to_maintain_liabilities: true,
        is_clawback_enabled: true,
      },
      {
        asset_type: "liquidity_pool_shares",
        liquidity_pool_id: POOL,
        balance: "1.2345678",
        limit: "10.0000000",
      },
      { asset_type: "native", balance: "100.0000001" },
    ],
    data: {},
    flags: { auth_immutable: true },
    sponsor: SPONSOR.publicKey(),
    num_sponsoring: 1,
    num_sponsored: 0,
  });
  expect(openOffers).toEqual([
    {
      id: "7",
      selling: `USD:${ISSUER}`,
      buying: "native",
      amount: "0.5000000",
      price: "0.6666667",
    },
  ]);
});

test("a missing trustline, pool share, offer or data entry refuses the read", async () => {
  await refused(listing([]), [own({ subEntries: 1 }), assetLine(USD)]);
  await refused(listing([]), [own({ subEntries: 2 }), poolLine()]);
  await refused(listing([USD_LISTED], [7]), [
    own({ subEntries: 3 }),
    assetLine(USD),
    offer(7),
    offer(8),
  ]);
  // The index never lists data entries, so an account that has one is one short.
  await refused(listing([USD_LISTED]), [own({ subEntries: 2 }), assetLine(USD)]);
});

test("a pool share proves two sub-entries, never one", async () => {
  await refused(listing([`pool:${POOL}`]), [own({ subEntries: 1 }), poolLine()]);
  const read = await readIndexedAccount(
    ADDRESS,
    index(listing([`pool:${POOL}`]), [own({ subEntries: 2 }), poolLine()])
  );
  expect(read.account.balances).toHaveLength(2);
});

test("an outdated list is refused even when its count matches", async () => {
  const gone = `EUR-${ISSUER}`;
  await refused(listing([gone]), [own({ subEntries: 1 }), assetLine(USD)]);
});

test("an entry listed twice proves nothing extra", async () => {
  await refused(listing([USD_LISTED, USD_LISTED]), [own({ subEntries: 2 }), assetLine(USD)]);
});

test("an account holding nothing reads as empty", async () => {
  const { account, openOffers } = await readIndexedAccount(
    ADDRESS,
    index(listing([]), [own({ subEntries: 0 })])
  );
  expect(account.balances).toEqual([{ asset_type: "native", balance: "100.0000001" }]);
  expect(openOffers).toEqual([]);
});

test("an account the ledger or the index does not have is an outage, never 'not found'", async () => {
  await refused(listing([]), []);
  await refused({}, [own({ subEntries: 0 })], { status: 404 });
});

test("an index answer that is not the account's, or does not parse, is refused", async () => {
  const held = [own({ subEntries: 1 }), assetLine(USD)];
  await refused({ ...listing([USD_LISTED]), account_id: ISSUER }, held);
  await refused({ account_id: ADDRESS, exists: false }, held);
  await refused({ ...listing([]), trustlines: null }, held);
  await refused(listing(["USD"]), held);
  await refused({ ...listing([USD_LISTED]), offers: [{ offer_id: "7" }] }, held);
  await refused(listing([USD_LISTED]), held, { status: 503 });
});

test("entries read at two ledgers are refused", async () => {
  const assets = Array.from({ length: 250 }, (_, i) => new Asset(`A${i}`, ISSUER));
  const list = listing(assets.map((a) => `${a.getCode()}-${ISSUER}`));
  const held = [own({ subEntries: 250 }), ...assets.map((a) => assetLine(a))];
  const steady = index(list, held);
  expect((await readIndexedAccount(ADDRESS, steady)).account.balances).toHaveLength(251);
  expect(steady.calls).toBe(2);
  await refused(list, held, { ledgerOf: (call) => LEDGER + call });
});

test("an RPC that does not say who sponsors the account is refused", async () => {
  await refused(listing([]), [own({ subEntries: 0 })], { noExt: true });
});

test("only mainnet with a key has an index to fall back on", () => {
  const saved = process.env.STELLARINDEX_API_KEY;
  try {
    process.env.STELLARINDEX_API_KEY = "synthetic";
    expect(defaultAccountIndex("mainnet")).not.toBeNull();
    expect(defaultAccountIndex("testnet")).toBeNull();
    delete process.env.STELLARINDEX_API_KEY;
    expect(defaultAccountIndex("mainnet")).toBeNull();
  } finally {
    if (saved === undefined) delete process.env.STELLARINDEX_API_KEY;
    else process.env.STELLARINDEX_API_KEY = saved;
  }
});

const NO_DEFI: ResolveDefiPositionsDeps = {
  octopos: { baseUrl: "" },
  directRead: { registryEntries: [] },
};
const down = (): FakeAnswer => ({ status: 500 });

function read(
  hosts: Parameters<typeof fakeProviders>[0],
  over: AccountReadOptions & { retries?: boolean } = {}
) {
  const fake = fakeProviders(hosts);
  const { retries, ...options } = over;
  const deps = Object.keys(hosts).map((host): HorizonDeps => ({
    baseUrl: `https://${host}`,
    fetch: fake.fetch,
    client: { ...(!retries && { policy: { maxRetries: 0 } }), random: () => 0 },
  }));
  return readAccountStateFrom(ADDRESS, "testnet", deps[0]!, NO_DEFI, {
    ...OFFLINE_SOROBAN_TOKENS,
    fallbacks: deps.slice(1),
    referenceLedger: async () => LEDGER,
    buildsNothing: true,
    ...options,
  });
}

const holding = (over: Partial<Own> = {}) =>
  index(listing([USD_LISTED]), [own({ subEntries: 1, ...over }), assetLine(USD)]);

test("with every provider down the analysis reads through the index and says what it does not know", async () => {
  await inRequestContext(async () => {
    const state = await read({ a: down, b: down }, { accountIndex: holding({ sponsoring: 2 }) });
    expect(state).toMatchObject({
      sequence: "42",
      nativeBalanceLumens: "100.0000001",
      numSubEntries: 1,
      subEntryMismatch: false,
      claimableBalances: [],
      claimableBalancesUnknown: true,
      numSponsoring: 2,
      sponsoredEntries: [],
      sponsorshipEnumerationIncomplete: true,
      snapshotLedger: LEDGER,
    });
    expect(state.trustlines.map((t) => t.asset)).toEqual([`USD:${ISSUER}`]);
    expect(pinnedHorizonSource("testnet")).toBeUndefined();
  });
});

test("a lone provider's outage reaches the index too", async () => {
  const state = await read({ a: down }, { accountIndex: holding() });
  expect(state.claimableBalancesUnknown).toBe(true);
  expect(state.sponsorshipEnumerationIncomplete).toBe(false);
});

test("a read something is built from never uses the index", async () => {
  const accountIndex = holding();
  await expect(
    read({ a: down, b: down }, { accountIndex, buildsNothing: false })
  ).rejects.toBeInstanceOf(UpstreamError);
  expect(accountIndex.calls).toBe(0);
});

test("a provider's 'no such account' is the answer, and the index is not asked", async () => {
  const accountIndex = holding();
  await expect(
    read({ a: () => ({ status: 404 }), b: down }, { accountIndex })
  ).rejects.toBeInstanceOf(AccountNotFoundError);
  expect(accountIndex.calls).toBe(0);
});

test("providers that hang leave the index its time, whoever else waits for them", async () => {
  const hosts = { a: hang, b: hang };
  for (const requests of [["analysis"], ["analysis", "plan"], ["plan", "analysis"]]) {
    const clock = virtualTime();
    try {
      const ended = await Promise.all(
        requests.map((name) => {
          // Only an analysis has the index behind it.
          const accountIndex = name === "analysis" ? holding() : null;
          const options = { accountIndex, retries: true, recentCloseActivity: true };
          return inRequestContext(() => runBuildingNothing(() => read(hosts, options))).then(
            ({ claimableBalancesUnknown }) => [name, claimableBalancesUnknown, clock.elapsed()],
            (error: unknown) => [name, error instanceof UpstreamError, clock.elapsed()]
          );
        })
      );
      const at = {
        analysis: REQUEST_DEADLINE_MS - ACCOUNT_INDEX_RESERVE_MS,
        plan: REQUEST_DEADLINE_MS,
      };
      expect(ended).toEqual(requests.map((name) => [name, true, at[name as keyof typeof at]]));
    } finally {
      clock.restore();
    }
  }
});
