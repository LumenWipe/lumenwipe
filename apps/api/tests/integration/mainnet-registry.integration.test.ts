import { afterAll, expect, test } from "bun:test";
import {
  Account,
  Address,
  Contract,
  Keypair,
  TransactionBuilder,
  rpc as stellarRpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASES } from "@/config/networks";
import { codeMatchesEntry, entriesForNetwork, entriesForProtocol } from "@/lib/contract-registry";
import { contractDataEntry, instanceOfEntry } from "@/lib/stellar/contract-data";
import {
  batchReaderOf,
  resolveCodeRefs,
  type CodeIdentity,
  type CodeRef,
} from "@/lib/stellar/contract-instance";
import { enumerateAquariusPools } from "@/lib/defi-positions/testnet-direct-read";
import { getRpcServer } from "@/lib/stellar/rpc";
import { UpstreamError } from "@/lib/stellar/upstream-client";
import {
  PHOENIX_BLENDED_VERSION,
  phoenixConfigKey,
  phoenixNewLpKey,
  phoenixShareToken,
  phoenixStakeConfigKey,
  phoenixStakeContract,
  phoenixUnbondToken,
  phoenixWithdrawArgs,
} from "@/lib/defi-exits/phoenix";
import { readLiveCodes } from "../support/live-codes";
import { ReadStatusRecorder } from "../support/read-status";

// Read-only against live mainnet RPC: no account, no transaction, no funds. Every verifiedLive
// mainnet entry must still run the code it was verified as, or exits on that protocol would halt
// at the registry gate (or, worse, a redeploy would be building against the wrong interface).
// Opt-in like every integration test: `bun run test:integration`.
const RUN_INTEGRATION = !!process.env.LUMENWIPE_RUN_INTEGRATION;

// The on-chain monitors workflow reads this file to tell a registry mismatch from a read the
// provider did not answer. Unset everywhere else, where nothing is written.
const readStatus = new ReadStatusRecorder();
afterAll(() => readStatus.write(process.env.REGISTRY_STATUS_FILE));

test.skipIf(!RUN_INTEGRATION)(
  "every verifiedLive mainnet registry entry still resolves on live mainnet with its recorded wasmHash",
  readStatus.watch(async () => {
    const rpc = getRpcServer("mainnet");
    const entries = entriesForNetwork("mainnet").filter((e) => e.verifiedLive);
    expect(entries.length).toBeGreaterThan(0);
    const codes = await onceMoreIfRateLimited(() =>
      readLiveCodes(
        rpc,
        entries.map((e) => e.address)
      )
    );
    const mismatches: string[] = [];
    for (const entry of entries) {
      const live = codes.get(entry.address) ?? null;
      if (live === null || !codeMatchesEntry(entry, live)) {
        mismatches.push(
          `${entry.protocol} ${entry.kind} ${entry.address}: live ${JSON.stringify(live)}, registry ${entry.wasmHash}`
        );
      }
    }
    expect(mismatches).toEqual([]);
  }),
  120_000
);

/** Each contract's instance storage, by the JSON form of each key, all read in one request. */
async function instanceStorages(contracts: string[]): Promise<Array<Map<string, unknown>>> {
  const keys = contracts.map((contract) => new Contract(contract).getFootprint());
  const entries = await entriesByKey(keys);
  return keys.map((key) => {
    const data = entries.get(key.toXdr("base64"));
    const storage = data ? instanceOfEntry(data).storage : null;
    return new Map(
      (storage ?? []).map((e) => [JSON.stringify(scValToNative(e.key)), scValToNative(e.val)])
    );
  });
}

const hex = (value: unknown): string =>
  Buffer.from(value as Uint8Array | { data: number[] } as never).toString("hex");

test.skipIf(!RUN_INTEGRATION)(
  "the code the mainnet factories deploy today is the code the registry's representative pools run",
  readStatus.watch(async () => {
    // A registry that only re-reads its own representatives would stay green after a protocol
    // rotated its pool code: every new pool would run a hash the registry does not know, and
    // positions in them would be unexitable. So the deployers' current hashes are checked too.
    const aquariusRouter = entriesForProtocol("mainnet", "aquarius").find(
      (e) => e.kind === "router"
    )!;
    const blend = entriesForProtocol("mainnet", "blend");
    const blendFactories = blend.filter((e) => e.kind === "factory");
    const [router, ...factories] = await instanceStorages([
      aquariusRouter.address,
      ...blendFactories.map((factory) => factory.address),
    ]);
    // Once the release its protocol announced is applied, a new pool takes its code from there and
    // not from the hash the router keeps.
    const aquariusPools = entriesForProtocol("mainnet", "aquarius").filter(
      (e) => e.kind === "pool"
    );
    const released = await onceMoreIfRateLimited(() =>
      resolveCodeRefs(
        batchReaderOf(getRpcServer("mainnet")),
        aquariusPools.map((e): CodeRef | null => {
          const owner = e.executableOwner ?? e.announcedExecutableOwner;
          const tag = e.executableTag ?? e.announcedExecutableTag;
          return owner && tag ? { kind: "external-ref", owner, tag } : null;
        })
      )
    );
    const ROUTER_HASHES: Record<string, string> = {
      constant_product: "ConstantPoolHash",
      stable: "StableSwapPoolHash",
      concentrated: "ConcentratedPoolHash",
    };
    for (const [i, pool] of aquariusPools.entries()) {
      const deployed: CodeIdentity = released[i] ?? {
        kind: "wasm",
        wasmHash: hex(router!.get(`["${ROUTER_HASHES[pool.version]}"]`)),
      };
      expect({ ...deployed, isListed: codeMatchesEntry(pool, deployed) }).toEqual({
        ...deployed,
        isListed: true,
      });
    }

    expect(blendFactories.length).toBeGreaterThan(2);
    for (const [i, factory] of blendFactories.entries()) {
      const meta = factories[i]!.get('"PoolMeta"') as { pool_hash: unknown; backstop: unknown };
      const deploys = hex(meta.pool_hash);
      const pool = blend.find(
        (e) => e.kind === "pool" && e.version === factory.version && e.wasmHash === deploys
      );
      const backstop = blend.find((e) => e.kind === "backstop" && e.address === meta.backstop);
      expect({ factory: factory.address, deploys, pool: !!pool, backstop: !!backstop }).toEqual({
        factory: factory.address,
        deploys,
        pool: true,
        backstop: true,
      });
    }
  }),
  120_000
);

/** What a Blend backstop's instance names, and the pools its reward zone holds. */
async function readBlendBackstops(
  backstops: string[]
): Promise<Array<{ emitter: string; rewardZone: string[] }>> {
  const instances = backstops.map((backstop) => new Contract(backstop).getFootprint());
  const zones = backstops.map((backstop) =>
    xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(backstop).toScAddress(),
        key: xdr.ScVal.scvSymbol("RZ"),
        durability: xdr.ContractDataDurability.persistent,
      })
    )
  );
  const entries = await entriesByKey([...instances, ...zones]);
  return backstops.map((_, i) => {
    const instance = entries.get(instances[i]!.toXdr("base64"))!;
    const zone = entries.get(zones[i]!.toXdr("base64"));
    const emitter = instanceOfEntry(instance).storage!.find(
      (e) => scValToNative(e.key) === "Emitter"
    )!;
    return {
      emitter: scValToNative(emitter.val) as string,
      rewardZone: zone ? (scValToNative(contractDataEntry(zone).val) as string[]) : [],
    };
  });
}

// A deposit that backs a pool is read from the registered backstops and withdrawn through the one
// the pool names. A pool listed without its own backstop would show no deposit at all.
test.skipIf(!RUN_INTEGRATION)(
  "every listed mainnet Blend pool names a backstop the registry lists",
  readStatus.watch(async () => {
    const blend = entriesForProtocol("mainnet", "blend");
    const pools = blend.filter((e) => e.kind === "pool");
    const backstops = new Set(blend.filter((e) => e.kind === "backstop").map((e) => e.address));
    const storages = await instanceStorages(pools.map((pool) => pool.address));
    const unlisted = pools.flatMap((pool, i) => {
      const named = storages[i]!.get('"Backstop"');
      return backstops.has(named as string) ? [] : [`${pool.address}: ${String(named)}`];
    });
    expect(pools.length).toBeGreaterThan(0);
    expect(unlisted).toEqual([]);
  }),
  120_000
);

// Blend adds a pool, or moves to another backstop, without this registry. A position in a pool that
// is missing here is neither shown nor exited, so the monitors report it. Only they do: what another
// protocol deploys must not hold up a pull request.
test.skipIf(!RUN_INTEGRATION || !process.env.REGISTRY_STATUS_FILE)(
  "every mainnet pool and backstop that Blend pays emissions to is in the registry",
  readStatus.watch(async () => {
    const blend = entriesForProtocol("mainnet", "blend");
    const listed = new Set(blend.map((e) => e.address));
    const backstops = await readBlendBackstops(
      blend.filter((e) => e.kind === "backstop").map((e) => e.address)
    );
    const emitters = [...new Set(backstops.map((backstop) => backstop.emitter))];
    const paid = (await instanceStorages(emitters)).map((s) => s.get('"Backstop"') as string);
    const pools = backstops.flatMap((backstop) => backstop.rewardZone);
    expect(pools.length).toBeGreaterThan(0);
    expect([...paid, ...pools].filter((address) => !listed.has(address))).toEqual([]);
  }),
  120_000
);

// An entry is read from one pool and speaks for all of its type. A pool an upgrade has left behind
// runs code no entry lists once the new code is pinned, and halts the close of every account that
// could hold a position in it. So the code of each pool is checked, not only the representative's.
test.skipIf(!RUN_INTEGRATION)(
  "every live mainnet Aquarius pool runs code the registry lists",
  readStatus.watch(async () => {
    const aquarius = entriesForProtocol("mainnet", "aquarius");
    const router = aquarius.find((e) => e.kind === "router")!;
    const listed = aquarius.filter((e) => e.kind === "pool");
    const readPools = async () => {
      const problems: string[] = [];
      const pools = await onceMoreIfRateLimited(() =>
        enumerateAquariusPools(getRpcServer("mainnet"), router, (_, reason) =>
          problems.push(reason)
        )
      );
      for (const { pool, code } of pools ?? []) {
        if (code === null || !listed.some((e) => codeMatchesEntry(e, code))) {
          problems.push(`${pool} runs ${JSON.stringify(code)}`);
        }
      }
      return { count: pools?.length ?? 0, problems };
    };
    let read = await readPools();
    // A node a ledger behind the one that listed a new pool has no entry for it yet.
    if (read.problems.length > 0) read = await readPools();
    expect(read.problems).toEqual([]);
    expect(read.count).toBeGreaterThan(100);
  }),
  120_000
);

/** One provider call, retried once after a pause if the provider is busy, never otherwise. */
async function onceMoreIfRateLimited<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (!(err instanceof UpstreamError) || err.kind !== "rate_limited") throw err;
    await Bun.sleep(20_000);
    return call();
  }
}

/** Ledger entries by key in one request, retried once after a pause if the provider is busy. */
async function entriesByKey(keys: xdr.LedgerKey[]): Promise<Map<string, xdr.LedgerEntryData>> {
  const rpc = getRpcServer("mainnet");
  const res = await onceMoreIfRateLimited(() => rpc.getLedgerEntries(...keys));
  return new Map(res.entries.map((e) => [e.key.toXdr("base64"), e.val]));
}

const poolStorageKey = (pool: string, key: number): xdr.LedgerKey =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(pool).toScAddress(),
      key: xdr.ScVal.scvU32(key),
      durability: xdr.ContractDataDurability.persistent,
    })
  );

let phoenixPoolEntries: Promise<Map<string, xdr.LedgerEntryData>> | null = null;

/** Every listed mainnet Phoenix pool's CONFIG and reserves, in one request shared by the tests. */
function readPhoenixPools(): Promise<Map<string, xdr.LedgerEntryData>> {
  phoenixPoolEntries ??= entriesByKey(
    entriesForProtocol("mainnet", "phoenix")
      .filter((e) => e.kind === "pool")
      .flatMap((e) => [
        phoenixConfigKey(e.address),
        poolStorageKey(e.address, 1),
        poolStorageKey(e.address, 2),
      ])
  );
  return phoenixPoolEntries;
}

test.skipIf(!RUN_INTEGRATION)(
  "every listed mainnet Phoenix pool names, in its own CONFIG, a stake contract the registry lists, and that stake pays the pool's share_token on unbond; only a blended pool names itself",
  readStatus.watch(async () => {
    // A stake paying another token would make an unbond-then-withdraw chain hand the pool a token
    // it does not take; the adapter blocks that live, and this catches the registry drifting there.
    // A pool that names itself has no staking: only the blended code is registered that way.
    const phoenix = entriesForProtocol("mainnet", "phoenix");
    const poolEntries = await readPhoenixPools();
    const stakes = new Set(phoenix.filter((e) => e.kind === "stake").map((e) => e.address));
    const named = new Set<string>();
    const missing: string[] = [];
    const selfStaked: string[] = [];
    const unbondMismatches: string[] = [];
    const pairs: Array<{ pool: string; stake: string; shareToken: string }> = [];
    for (const pool of phoenix.filter((e) => e.kind === "pool")) {
      const data = poolEntries.get(phoenixConfigKey(pool.address).toXdr("base64"));
      const config =
        data?.type === "contractData"
          ? (scValToNative(data.contractData.val) as { stake_contract?: string })
          : {};
      const stake = config.stake_contract ?? "unreadable";
      if (stake === pool.address) {
        selfStaked.push(`${pool.version} ${pool.address}`);
        continue;
      }
      named.add(stake);
      if (!stakes.has(stake)) missing.push(`${pool.address}: ${stake}`);
      const shareToken = data ? phoenixShareToken(data) : null;
      const stakeContract = data ? phoenixStakeContract(data) : null;
      if (!shareToken || !stakeContract)
        unbondMismatches.push(`${pool.address}: CONFIG unreadable`);
      else pairs.push({ pool: pool.address, stake: stakeContract, shareToken });
    }
    const stakeKeys = [...new Set(pairs.map((p) => p.stake))].flatMap((stake) => [
      phoenixStakeConfigKey(stake),
      phoenixNewLpKey(stake),
    ]);
    const stakeEntries = stakeKeys.length > 0 ? await entriesByKey(stakeKeys) : new Map();
    for (const { pool, stake, shareToken } of pairs) {
      const pays = phoenixUnbondToken(
        stakeEntries.get(phoenixStakeConfigKey(stake).toXdr("base64")),
        stakeEntries.get(phoenixNewLpKey(stake).toXdr("base64"))
      );
      if (pays !== shareToken) {
        unbondMismatches.push(
          `${pool} -> ${stake}: unbond pays ${pays ?? "unreadable"}, share_token ${shareToken}`
        );
      }
    }
    expect(missing).toEqual([]);
    expect(selfStaked.filter((s) => !s.startsWith(`${PHOENIX_BLENDED_VERSION} `))).toEqual([]);
    expect(selfStaked.length).toBe(
      phoenix.filter((e) => e.kind === "pool" && e.version === PHOENIX_BLENDED_VERSION).length
    );
    expect([...stakes].filter((s) => !named.has(s))).toEqual([]);
    expect(unbondMismatches).toEqual([]);
  }),
  120_000
);

test.skipIf(!RUN_INTEGRATION)(
  "withdraw_liquidity built with the adapter's own arguments simulates on one listed mainnet Phoenix pool of each code",
  readStatus.watch(async () => {
    // A pool given another argument count than its code declares answers
    // Error(WasmVm, UnexpectedSize), so every exit from it would fail at simulation. Each pool is
    // withdrawn from as a real holder of its shares: its stake contract, which holds every bonded
    // share, or the pool itself when it names itself as its stake contract. Only simulated: the
    // source is a fresh public key with no secret anywhere, and nothing is submitted.
    const rpc = getRpcServer("mainnet");
    const poolEntries = await readPhoenixPools();
    const byCode = new Map<string, string>();
    for (const pool of entriesForProtocol("mainnet", "phoenix").filter((e) => e.kind === "pool")) {
      if (pool.wasmHash && !byCode.has(pool.wasmHash)) byCode.set(pool.wasmHash, pool.address);
    }
    expect(byCode.size).toBeGreaterThan(1);
    const source = new Account(Keypair.random().publicKey(), "0");
    const results: Record<string, unknown> = {};
    for (const [hash, pool] of byCode) {
      const config = poolEntries.get(phoenixConfigKey(pool).toXdr("base64"));
      const holder = config ? phoenixStakeContract(config) : null;
      const reserve = (key: number) =>
        scValToNative(
          contractDataEntry(poolEntries.get(poolStorageKey(pool, key).toXdr("base64"))!).val
        ) as bigint;
      const empty = reserve(1) === 0n && reserve(2) === 0n;
      const floor = empty ? 0n : 1n;
      const tx = new TransactionBuilder(source, {
        fee: "100",
        networkPassphrase: NETWORK_PASSPHRASES.mainnet,
      })
        .addOperation(
          new Contract(pool).call(
            "withdraw_liquidity",
            ...phoenixWithdrawArgs(holder ?? pool, 1_000n, floor, floor)
          )
        )
        .setTimeout(0)
        .build();
      const simulation = await onceMoreIfRateLimited(() => rpc.simulateTransaction(tx));
      results[`${hash} ${pool}`] = stellarRpc.Api.isSimulationSuccess(simulation)
        ? (scValToNative(simulation.result!.retval) as bigint[]).map(String)
        : `error: ${String((simulation as { error?: unknown }).error).split("\n")[0]}`;
      if (empty) expect(results[`${hash} ${pool}`]).toEqual(["0", "0"]);
      await Bun.sleep(2_000);
    }
    for (const [key, result] of Object.entries(results)) {
      expect({ [key]: Array.isArray(result) && result.length === 2 }).toEqual({ [key]: true });
    }
  }),
  180_000
);
