# The versioned contract registry

`src/config/contract-registry.json` records the DeFi contracts LumenWipe knows: for each deployed
instance, its address, the protocol and version it belongs to, and the `wasmHash` (SHA-256 of the
deployed code) it was verified as running. See
[architecture.md](../../../../../docs/architecture.md) §9.

Two consumers read it:

- The testnet detection fallback probes the listed contracts for an account's positions and
  confirms each is still running its recorded hash.
- Exit adapters resolve a position's contract through `resolveCode(network, code)` before
  building anything, where `code` is what `readLiveCodeIdentity` read from the ledger. An unknown
  code flags the position for manual review and **builds nothing** (§9.9). Resolution is scoped to
  the network an entry was verified on.

A contract's code is its Wasm hash and how the instance reaches it. Most instances carry the hash
themselves. A CAP-85 external reference instead names an owner contract and a tag, and the owner's
persistent entry for that tag holds the hash; the owner can repoint the tag without touching the
instance. Such an entry pins `executableOwner` and `executableTag` next to `wasmHash`, the hash
is re-read from the owner on every resolution, and a match needs all three. Code carried by the
instance never matches a pinned entry, and a reference never matches an entry that names none.

The registry is community-updated by pull request (§14). A protocol upgrade is a new entry here
plus an adapter change, never a rewrite (§18).

## Adding an entry

1. Fetch the contract's code hash from the ledger yourself - for example
   `stellar contract fetch --id C... --network testnet | sha256sum`, or read the contract instance
   over RPC `getLedgerEntries` and take the wasm hash from its executable. Never copy a hash from a
   forum post or another registry.
2. Add one object to `entries`:
   - `network`: `mainnet` or `testnet` - the one network you verified this instance on
   - `protocol`: one of `blend`, `aquarius`, `soroswap`, `phoenix`, `fxdao`
   - `kind`: `pool`, `pair`, `backstop`, `stake`, `vault`, `factory`, `router`, `aggregator`, or
     `adapter`, or `executable-owner`. `stake` is a protocol's separate staking contract (Phoenix's `bond`/`unbond`
     target) - registered like any other code-representative entry, resolved the same way a plan's
     other touched contracts are.
     `aggregator` and `adapter` are Soroswap's swap aggregator and the per-protocol adapters it
     dispatches to; a token conversion may invoke only those, the router, and the token itself
     (`soroswapConversionContracts`). A `pair` entry is one
     representative factory-deployed pair: every pair the factory deploys shares its code hash, so
     one entry lets `resolveCode` recognize all of them, and detection enumerates the pairs
     themselves from the factory rather than from this file. Aquarius pools work the same way, one
     `pool` entry per pool code (`version`: `constant_product`, `stable`, `concentrated`), with the
     pools enumerated from the router; the entries stand for their code and are never read for
     balances themselves. Such code-representative entries are trusted at read time - the
     live integration test (`bun run test:integration`) is what re-checks that each still runs the
     recorded hash. An `executable-owner` is the contract whose tags name other entries' code: it is
     listed so detection verifies its own code on every read (it decides what every referencing
     contract runs) and is never a contract an exit or a conversion may touch
   - `address`: the deployed contract (`C...`, checksum-validated)
   - `wasmHash`: 64 lowercase hex characters. `null` is allowed only with `verifiedLive: false`,
     for a contract the protocol documents but that does not currently resolve on-chain
   - `executableOwner` and `executableTag` (together, only for an instance whose executable is a
     CAP-85 external reference): the owner contract and tag it names; `wasmHash` is then the hash
     the owner's tag entry holds. On one network a hash is either always carried by the instance
     or always reached through one owner and tag; the validator rejects a mix, except while a
     protocol [moves from one to the other](#an-announced-shared-release)
   - `announcedWasmHash` and `announcedVerifiedBy` (together, optional): the code of an upgrade the
     contract has announced and not applied yet, and how it was reviewed. See
     [An announced upgrade](#an-announced-upgrade)
   - `announcedExecutableOwner` and `announcedExecutableTag` (together, optional): the reference
     through which the protocol has announced its contracts will take their code. See
     [An announced shared release](#an-announced-shared-release)
   - `version`: the protocol's own version name, e.g. `"v2"`
   - `label`: what this is, and any caveat (e.g. "reference only, not probed for balances")
   - `verifiedLive`: whether the address resolved on-chain when you checked
   - `verifiedBy` (required on mainnet): the exact command or explorer link from step 1, so a
     reviewer can re-run the verification. A note about a check recorded only in a pull request
     names that pull request (`(#581)`)
   - `source` (required on mainnet): where the address and its code are published or named: the
     protocol's docs or contracts file, an explorer directory entry, or the contract whose own
     config points at this one
   - `verifiedAt` (required on mainnet): `YYYY-MM-DD`, the day you ran step 1. Never earlier than
     the file's `lastVerified`
   - `ownDeployment: true` (testnet only): the contract is one LumenWipe deployed itself, for
     example a redeploy of a protocol's real code when its own testnet deployment is gone. It
     needs a `verifiedBy` that says how it was deployed, and the validator refuses it on mainnet,
     where every entry must be the protocol's own deployment

   On testnet `verifiedBy`, `source` and `verifiedAt` are optional and validated when present.

3. Run `bun test tests/unit/contract-registry.test.ts` from `apps/api`. The suite validates the
   shipped JSON on every run, so a malformed edit fails CI before it can ship.

One entry per pull request, with the verification evidence in the PR description.

Adding, removing or re-pinning an entry also means running `bun run wasmlock:sync --write`
(from the repository root or from `apps/api`) and committing the lockfile for its network,
`src/config/wasmlock.json` (mainnet) or `src/config/wasmlock.testnet.json` (testnet): the
[`wasmlock`](https://github.com/LumenWipe/wasmlock) lockfiles that pin the same contracts and
their interface snapshots. `--network <network>` limits the run to one of them. `bun run wasmlock:sync` alone prints what differs. The registry is never
written by it, and a unit test fails when the two disagree. The lockfile is generated by the tool,
never edited by hand.

After an upstream upgrade, `bun run wasmlock:repin` does the mechanical part of a re-pin: it reads the new
hash from the ledger and writes the entry, the lockfile and the changelog. The on-chain monitor runs it
and opens the pull request ([monitoring plan](../../../../../docs/monitoring-plan.md)). It groups every
contract of a network that changed, since protocols upgrade several at once. The review below still
belongs to a person. `verifiedBy` is replaced, because the old text describes the old code.

A new code of the Aquarius router makes every read list the pools of each token set again, until the
code is added to `COUNTS_EVERY_POOL` in `src/lib/defi-positions/testnet-direct-read.ts`. That is safe
and costs a few more calls. Add it once `init_standard_pool`, `init_stableswap_pool` and
`init_concentrated_pool` have been run with it, simulated on the network or locally on the ledger's
state, and each has raised the router's `PoolCounter`, and once its Wasm shows that no other function
adds a pool to `TokensSetPools`.

## An announced upgrade

Some protocols announce an upgrade on the ledger days before it can be applied. Waiting for it to be
applied halts every close that reads the contract until a re-pin is merged and deployed; for the
Aquarius router that is every mainnet close. So once a person has reviewed the announced code, its
entry can carry it in `announcedWasmHash`, and the API accepts both codes: the current one until the
upgrade is applied, the announced one after.

- The review is the same as a re-pin's, before the fact: read the hash from the contract's own
  announcement, compare the interfaces, and run the calls an exit makes against the uploaded Wasm.
  `announcedVerifiedBy` says what was run.
- Never add a hash nobody reviewed. Any other new code still halts.
- It is refused on an entry with an `executableOwner`, whose code is decided by another contract.
- The monitor stays quiet when the announced code goes live, and `wasmlock` reports it as drift.
  `bun run wasmlock:repin` moves the hash to `wasmHash` and removes both fields, so the old code stops
  being accepted. Merge that only once every contract that runs the entry's code is on the new one: an
  entry is read from one pool and speaks for all of its type, and a pool left behind would be unknown.
  `mainnet-registry.integration.test.ts` checks the code of every mainnet Aquarius pool, so it fails
  on a re-pin made too early. If the protocol cancels the upgrade, remove both fields by hand.

## An announced shared release

A protocol can also announce that its contracts will stop carrying their code and take it from one
contract of its own, by reference. They move one by one: an existing pool when the protocol enrols it,
a new one from the moment it is created. For a while the same code is reached both ways, and a pool of
unknown code can halt every close of the network, so both have to be known before the first one moves.

- List the contract that holds the tags as an `executable-owner`, with its own code and, if it has
  announced one, the next. It decides what every pool runs, so every read verifies it. Its
  `announcedVerifiedBy` says what the release holds and what was run with it applied.
- Set `announcedExecutableOwner` and `announcedExecutableTag` on each entry whose contracts will move.
  The validator refuses an owner that is not listed and verified live. Both codes the entry pins are
  accepted both ways, so the release's next code can be announced in `announcedWasmHash` too.
- `bun run wasmlock:repin` leaves both fields in place. It does not follow a contract that has
  moved: it lists it as left out.
- Once every contract has moved, replace them by hand with `executableOwner` and `executableTag`, and
  `wasmHash` with the hash the tag holds. Code carried by an instance then stops being accepted. Not
  before: a pool that has not moved would be unknown. Not while a later release is announced either:
  such an entry cannot carry an announced code.

## Refreshing it

The file carries `lastVerified` and `validUntil`, and `isRegistryFresh()` is fail-closed past
`validUntil`, the same convention as the exchange registry. Refreshing is bounded, manual work:
re-resolve every entry's address on its network, confirm the hash still matches, set
`lastVerified` to today and `validUntil` out again, and say in the PR what you checked. A full
refresh checks every entry, so it also sets every dated entry's `verifiedAt` to today and adds
the check to its `verifiedBy` with the pull request's number.

The three dates mean different things:

- `verifiedAt`, per entry: the last day that entry's live code was checked against its hash. An
  entry added or re-pinned after a full refresh carries a later date than the file.
- `lastVerified`, per file: the last full refresh. The validator refuses any `verifiedAt` earlier
  than it, so it is the oldest date any entry can carry.
- `validUntil`, per file: the gate. Past it the API and the web refuse every exit through a
  registered contract. Per-entry dates never change that.

CI warns about any entry last verified more than 60 days ago (`ENTRY_STALE_DAYS`): the `api`
check job runs `bun run --filter '@lumenwipe/api' registry:staleness`, which prints one GitHub
`::warning::` annotation per such entry and still passes. Only a registry that fails validation
fails the step. The warning names the entries a refresh should reach first; it is not a second
expiry. The daily mainnet canary (below) re-reads hashes automatically, but it does not move
`verifiedAt`, which records a check someone ran and wrote down.

## What reviewers hold the line on

- The hash was independently verified on-chain (re-run `verifiedBy`, or the command in step 1).
- `source` names a place the protocol publishes the address, or a contract that names it, and
  `verifiedAt` is the day that check was run, not the day the pull request was merged.
- Many instances may share one hash (every pool a factory deploys does), but one hash never maps
  to two different protocol versions - the validator rejects the contradiction, and a genuine
  collision needs a human decision, not a merge.
- Removing an entry is a breaking act: positions on that version stop resolving and start
  flagging for manual review. That can be correct (a compromised version) but never silent.

## Mainnet entries

Mainnet detection comes from OctoPos; the registry is consulted at build time (the exit runner's
gate) and by the web anchor (routers and backstops an exit may call). Every mainnet entry was
verified the same way as testnet - the protocol's own published addresses (Blend:
`docs.blend.capital/mainnet-deployments` and `blend-capital/blend-utils` `mainnet.contracts.json`;
Soroswap: `soroswap/core` `public/mainnet.contracts.json`; Aquarius: `docs.aqua.network`
addresses-and-networks plus the router's own `ConstantPoolHash`/`StableSwapPoolHash`/
`ConcentratedPoolHash`; Phoenix: the [stellar.expert directory](https://stellar.expert/explorer/public/directory)'s
`Phoenix Pool` entries and the mainnet factory's own `query_pools`, since Phoenix publishes no
mainnet address list of its own - each pool's own `query_config` gives its `stake_contract`, so
the stake entries come from the pools themselves, not a second directory search; FxDAO:
`fxdao.io/docs/addresses`) against the live instance's executable hash - and, as a third opinion, the
[stellar.expert directory](https://stellar.expert/explorer/public/directory): where it names a
contract, the label agrees (Blend Pool Factory, Blend Backstop, Blend Pool, SoroSwap, SoroSwap
Router, Aquarius Router, Aquarius Pool, Phoenix Pool), and entries it does not list say so. Pools
and pairs are code-representative: one per code hash, never a list of every deployment - Phoenix
has four live pool code hashes among its factory's pools, so all four are registered. Blend and
Phoenix pools go further: the web lets an exit move the account's XLM, classic assets or held
tokens only through a contract this file names, and a Blend repay or a Phoenix withdrawal does, so
each live mainnet pool is listed by address. A Blend pool is added only when its instance runs the
registered V1 or V2 pool hash and its factory's `is_pool` returns true (candidates: the pools in use
that the on-chain monitors report, the reward zones of the backstops in `blend-utils` and on
`docs.blend.capital/mainnet-deployments`, and the directory's `Blend Pool` entries), together with
the backstop it names and the factory that deployed it if they are not listed yet; a Phoenix pool
only when it is a directory `Phoenix Pool` or listed by the factory's `query_pools`, runs a
registered pool hash, and is listed together with the stake contract its `CONFIG` names, since
`unbond` runs there. The one exception is the `blended` pool code (Phoenix's `pool_blended`): it is
deployed without staking, names itself as its stake contract and rejects any `auto_unstake`, so it
has no stake entry, the adapter never reads it as a stake contract or plans an `unbond` against
it, and the browser never lets `unbond` run on it, since it is not a `stake` entry. Its delegate
may lend part of each reserve to Blend; the adapter reads what is lent out and builds no
withdrawal larger than what the pool still holds. Four of those stake contracts run an
earlier build of the stake code, registered as its own hash after its interface and `BondingInfo`
layout were confirmed to match. The v2 stake code pays on `unbond` the token under its persistent
`NEWLP` key, not its `CONFIG.lp_token`; the mainnet registry integration test checks that every
listed stake pays its pool's `share_token`.
FxDAO's documented Vaults contract is the one mainnet exception: its live interface exposes only
`evict`/`upgrade`, not `pay_debt` or any other vault-management entrypoint. It is pinned to its
live hash under its own version, `wind-down`, so its code is recognized, and that version is listed
in `noExitVersions` (below), so no exit is built against it and no exit may touch it.

`bun run test:integration` includes a read-only mainnet canary
(`tests/integration/mainnet-registry.integration.test.ts`) that re-reads every `verifiedLive`
mainnet entry's hash; it needs no account and moves no funds.

## Versions with no exit

`noExitVersions` maps a protocol to the code versions registered only so they are recognized and
refused: code that exposes no exit entry point. An entry running one of them stays `verifiedLive`
(the canary keeps checking its hash), but it is never exit-capable: the API's conversion and
router lookups and the web's bundled lists of contracts an exit may touch all skip it, and the
protocol's adapter refuses it by name. A listed version must be one an entry of that protocol
runs, so a typo fails validation instead of leaving the real version exit-capable.
