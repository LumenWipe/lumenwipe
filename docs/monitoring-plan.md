---
title: "On-chain monitoring plan"
sidebarTitle: "Monitoring plan"
description: "What LumenWipe watches on the Stellar ledger, which threat each monitor traces back to, and what happens when one fires."
icon: "eye"
---

## 1. What are we monitoring?

LumenWipe closes Stellar accounts non-custodially. It deploys **no contracts of its own**, holds **no user
funds**, and has **no admin key over anyone's assets**. The private key that authorizes a close never leaves
the user's browser. That shapes this plan: most of what the threat model covers is client-side or
API-side and leaves no on-chain trace, so the on-chain surface is small and specific, and the rest is listed
in §3 as off-chain monitoring rather than padded into on-chain rules that could never fire.

What LumenWipe does have on the ledger is **two service accounts that hold a signing key**, and the
**third-party protocol contracts it reads and builds exits against**.

| Component                          | On-chain address                                            | Notes                                                                                                                                                                                                                                      |
| ---------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Mediator account (testnet)         | `GC74GMMLV3TEZEDPECBJFJHJAZECEK7AYALUO3WNL4ZDJFLMTVJF6LC5`  | Co-signs the forwarding payment of the exchange-mediator flow. Holds friendbot XLM; the no-surplus funding policy (base reserve only, nothing spendable) is for the mainnet account.                                                       |
| Mediator account (mainnet)         | `GBFJ7OLZPPDURGTB6W53E4BQHC64CLHBDRR27CR4NXOEWBYFUKPDRHL6`  | Co-signs the forwarding payment of the exchange-mediator flow. Funded to the base reserve only (1 XLM), so nothing is spendable. Listed in `ACCOUNTS` of the published `stellar.toml`.                                                     |
| Fee-bump sponsor (testnet)         | `GD6VXLZZPNRO4J2PNM4AUPS6OYMLPAE3XPSNCV2NSGEWN5FC2A7DCK5E`  | Pays the network fee for accounts sitting at their minimum balance, via CAP-15. Verifiable as `fee_account` on [`52cb1ed3…`](https://stellar.expert/explorer/testnet/tx/52cb1ed3f18d1a43e4c2abcf3813edabfc802fcd95141bb96f1f21add4f537d0). |
| Fee-bump sponsor (mainnet)         | `GCVVHPHNCI3UAFAZMU6JAXXEEH2YGCMSOB4ZCHS6O42YDRD7R6OLSD7H`  | Pays the network fee for accounts sitting at their minimum balance, via CAP-15. Funded with 100 XLM; the balance floor alerts below 50 XLM (§4) and the API sponsors at most 20 XLM of fees a day (`FEE_BUMP_DAILY_BUDGET_TOTAL_STROOPS`). |
| Rotation operator (testnet)        | `GD7VZL7FUZP4MZY2ROW4L7TQ4D2N47NRWWO2B4TJJWOFUV74AZZGYAHQ`  | Holds no key the API uses. Funds a new service account in a key rotation and receives the old one's balance when the rotation drains it; the forward check reads that drain by this address (§4).                                          |
| Rotation operator (mainnet)        | not yet deployed                                            | Set before the first mainnet rotation.                                                                                                                                                                                                     |
| Protocol contracts read and exited | The entries in `apps/api/src/config/contract-registry.json` | Third-party contracts (Blend, Aquarius, Soroswap, Phoenix, FxDAO, the xBull swap router and XOXNO's swap aggregator), not ours. We do not control them; we verify their code hash before building anything against them.                   |

The registry carries a `validUntil` date and every entry's `wasmHash`. **Keeping that file current is the
single most important piece of inventory hygiene here** - a stale entry is how a monitor, or an exit, quietly
starts working against the wrong code.

## 2. What could go wrong?

Carried over from the [threat model](/threat-model), which runs one STRIDE pass per surface. That document
identifies most threats by surface and category rather than by number, so each threat below is given a stable id
of the form `S<surface>.<Category>.<n>`. The mediator forward window carries its id in the threat model itself:
`S4a.Elevation.1` (threat model, Section 5) lists its controls, which of them
run today, and the tests that cover them.

| Threat ID           | Threat (from the threat model)                                                                                                                         | Affected component | Severity |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------ | -------- |
| `S4a.Elevation.1`   | The mediator is tricked into forwarding more than the merge actually delivered, paying the difference from its own balance (the documented TOCTOU gap) | Mediator account   | High     |
| `S4a.Spoofing.1`    | A caller submits a transaction shaped to make the mediator sign something other than its own forward payment                                           | Mediator account   | Critical |
| `S4a.Information.1` | The mediator's secret key leaks and is used to sign transactions LumenWipe never built                                                                 | Mediator account   | Critical |
| `S4b.Elevation.1`   | The fee sponsor is induced to pay fees for transactions that are not LumenWipe closes                                                                  | Fee-bump sponsor   | High     |
| `S4b.Denial.1`      | The fee sponsor is drained by repeated sponsored requests until it can no longer pay for legitimate closes                                             | Fee-bump sponsor   | Medium   |
| `S4b.Information.1` | The sponsor's secret key leaks and is used to sign or fee-bump arbitrary transactions                                                                  | Fee-bump sponsor   | Critical |
| `S7.Tampering.1`    | A protocol contract LumenWipe exits through is upgraded to code the registry has not verified                                                          | Protocol contracts | High     |

## 3. What does exploitation look like on-chain?

| Threat ID           | Exploitation scenario                                                                                                                                                                    | Observable on-chain effect(s)                                                                                                                                 |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `S4a.Elevation.1`   | An adversary who controls the account being merged drains it after co-signing, then submits: the merge delivers dust while the forward still pays the co-signed amount from the mediator | The mediator's native balance falls below its base reserve; a payment sourced from the mediator materially exceeds the `accountMerge` in the same transaction |
| `S4a.Spoofing.1`    | A malformed or hostile envelope is co-signed and submitted                                                                                                                               | A transaction carrying the mediator's signature whose operations are not exactly `accountMerge` into the mediator plus `payment` from it                      |
| `S4a.Information.1` | The leaked key signs transactions LumenWipe never produced                                                                                                                               | Any transaction signed by the mediator that LumenWipe's own records do not account for; any operation type other than the two above                           |
| `S4b.Elevation.1`   | The sponsor fee-bumps an envelope that is not a close                                                                                                                                    | A fee-bump where `fee_account` is the sponsor and the inner transaction's operations are not a LumenWipe close shape                                          |
| `S4b.Denial.1`      | Repeated sponsored requests exhaust the balance                                                                                                                                          | The sponsor's native balance trending toward its base reserve; a rising rate of `fee_account` appearances per hour                                            |
| `S4b.Information.1` | The leaked key pays fees for, or sources, arbitrary transactions                                                                                                                         | Any transaction where the sponsor is `source_account` rather than only `fee_account`                                                                          |
| `S7.Tampering.1`    | A pool is upgraded; LumenWipe builds an exit against an interface nobody verified                                                                                                        | The live executable hash of a registered contract no longer matches its `wasmHash` in the registry                                                            |

**Threats with no on-chain effect, monitored off-chain instead.** The threat model's surfaces 1, 2, 3, 5 and 6

- client-side key handling, the session state machine, API transaction construction, allowance revocation and
  Soroban conversion - either leave no trace on the ledger or are indistinguishable on-chain from a legitimate
  user-authorized action, because that is exactly what they are: the user signs in their own browser with their
  own key. A compromised frontend serving hostile bytes is the clearest example; the control against it is
  `verifyCloseTransaction`, the client-side trust anchor, not a ledger watcher. These are covered by
  application logging, the adversarial test suite and the integration suite in CI, and are recorded here so the
  gap is deliberate rather than overlooked.

## 4. What will we monitor for?

| Monitor ID              | Observable on-chain effect                         | Trigger condition & baseline                                                                                                                                                   | Monitoring rule                                                                         |
| ----------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| `S4a.Elevation.1.M.1`   | Mediator balance below base reserve                | Native balance < 1.0 XLM. Baseline: funded to base reserve only and never expected to fall below it.                                                                           | Alert on any drop below the reserve floor.                                              |
| `S4a.Spoofing.1.M.1`    | Mediator-signed transaction of an unexpected shape | Any transaction involving the mediator whose operations are not exactly `accountMerge` + `payment` from the mediator. Baseline: zero; every legitimate co-sign has that shape. | Alert on any other shape.                                                               |
| `S4a.Information.1.M.1` | Mediator as transaction source                     | Any transaction where the mediator is `source_account`. Baseline: zero; the API never sources from it.                                                                         | Alert immediately; treat as a suspected key compromise.                                 |
| `S4b.Elevation.1.M.1`   | Sponsor fee-bumping a non-close                    | Any fee-bump with the sponsor as `fee_account` whose inner transaction is not a close. Baseline: zero.                                                                         | Alert on the first occurrence.                                                          |
| `S4b.Denial.1.M.1`      | Sponsor balance trend                              | Native balance below a top-up floor, or sponsored transactions per hour above the observed norm. Baseline: to be set from the first 30 days of real usage rather than guessed. | Warn on the balance floor; warn on an unusual rate.                                     |
| `S4b.Information.1.M.1` | Sponsor as transaction source                      | Any transaction where the sponsor is `source_account` rather than only `fee_account`. Baseline: zero.                                                                          | Alert immediately; treat as a suspected key compromise.                                 |
| `S7.Tampering.1.M.1`    | Registry hash drift                                | A registered contract's live executable hash differs from its `wasmHash`. Baseline: every entry matches, as of `lastVerified`.                                                 | Alert on any mismatch; exits against that contract already fail closed in the meantime. |

Two of these are already enforced in code rather than only watched. `S7.Tampering.1.M.1` is the monitoring
counterpart of a control that exists: an unknown code version blocks the exit before any contract state is
read, and `mainnet-registry.integration.test.ts` and `testnet-registry.integration.test.ts` run that
comparison. `S4a.Elevation.1.M.1` monitors a
risk whose primary control is operational - the mediator holds no spendable surplus - so the alert exists to
catch the funding policy being broken, not to be the only thing standing in the way.

### Registry coverage by protocol (as of 2026-11-17)

The registry comparison behind `S7.Tampering.1.M.1` reads every mainnet and testnet entry with
`verifiedLive: true` (`mainnet-registry.integration.test.ts` and `testnet-registry.integration.test.ts`, in one
run). What each protocol's mainnet rows contribute today, from `contract-registry.json` (`lastVerified`
2026-11-17):

| Protocol | Mainnet entries compared on the hourly schedule                | Status                                                                                                                                                               |
| -------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Blend    | factory, backstop and pool, versions v1 and v2                 | Active. The same test also checks that each Blend factory deploys the registered pool code, and that every pool in use that runs it is listed here.                  |
| Aquarius | router and the three pool types                                | Active. The same test also checks the router's current pool hashes against the registry.                                                                             |
| Soroswap | factory, pair, router and aggregator                           | Active for the registry hash comparison. No deployer check.                                                                                                          |
| Phoenix  | pool and stake contracts, versions v1, v2 and blended          | Active for the registry hash comparison. No deployer check. Phoenix's exit also calls a stake contract, so a stake upgrade is covered by this row.                   |
| xBull    | the swap router (conversion quotes, not an exit)               | Active for the registry hash comparison. The router is the contract the browser's `verify()` allows a conversion through, so drift here is a conversion-path signal. |
| XOXNO    | the swap aggregator (conversion quotes, not an exit)           | Active for the registry hash comparison, for the same reason as xBull's router.                                                                                      |
| FxDAO    | the mainnet vault (wind-down code, `evict` and `upgrade` only) | Active for the registry hash comparison. No exit is built against it.                                                                                                |

The table records what the scheduled comparison covers, and where it does not.

The testnet entries (Blend, Aquarius, Soroswap, Phoenix and FxDAO) are compared on the same schedule since
2026-12-08. Before that they were only read by the integration suite on pull requests, so an upstream upgrade
on testnet went unseen until the next pull request: the testnet Aquarius router, pool codes and shared-release
owner were upgraded in place on 2026-12-08 and nothing reported it. A testnet entry that drifts halts testnet
exits at the registry gate just as a mainnet one does, and a testnet reset that removes a contract shows here
first. The deployer checks in the table are mainnet only. The one on the Blend pools in use, which looks at
the events of the last twelve hours, runs in this workflow and not on pull requests, because a pool that
somebody else deploys must not hold one up.

### How the live ones run

`.github/workflows/onchain-monitors.yml` runs the service-account checks and the registry
comparison every hour, and everything on demand from the Actions tab. All of them are read-only against
public endpoints: no account, no transaction, no funds.

**GitHub's own hourly schedule is best effort, and in practice it is not kept.** GitHub documents scheduled
workflows as delayed or dropped under load. Measured on 2026-11-27 over the 191 scheduled runs of this
workflow between 2026-10-20 and 2026-11-27: 21 percent of the expected hourly runs happened (191 of about
910), the median gap between two runs was 4.7 hours, the 90th percentile 7.8 hours and the longest gap 10.5
hours. The daily workflows of the repository ran on essentially every day of the same period, so the
schedule is accepted and it is the high frequency that is dropped.

**An external scheduler now starts the hourly run.** At minute 17 of every hour it starts this workflow
through `workflow_dispatch` with the input `cadence` set to `hourly`, and the two cron lines stay as the
fallback. Measured from the workflow's run list over the first week, 2026-11-27 20:17 UTC to 2026-12-04
20:17 UTC (168 hourly windows): 194 runs, of which 173 dispatched runs succeeded, 1 was cancelled and 20
scheduled runs succeeded. Successful runs covered 167 of the 168 windows; the median gap between two was
60.0 minutes, the 95th percentile 60.1 minutes and the longest 120 minutes. The one missed window was
2026-12-04 01:17 UTC: the trigger was delivered, but the first job hit its 2-minute timeout on a slow runner,
the run was cancelled, and every later job, the report included, was skipped, so the missed hour raised no
alert. That job's limit is now 10 minutes, and the heartbeat below makes a missed hour alert.

The input has three values: `hourly` is the hourly run (no comment on an open issue), `daily` is the 06:00
run (one comment a day on an open issue), and `manual`, the default, is a person's run from the Actions tab
(it comments on an open issue every time). GitHub refuses a dispatch whose `cadence` is not one of them:
verified on 2026-11-27, the REST API answers 422 and starts no run. A first job reads the event once,
refuses a schedule or value it does not know before any check runs, and the report job reads that
decision; a refused run is red and opens no issue. Two triggers close together run one after the other,
never at the same time. If a third arrives while one is running and one is waiting, it replaces the waiting
one, so a dispatch can be dropped; the checks are identical, so the only loss is that day's comment when the
dropped run was the daily one.

**A heartbeat alerts on a missed hour.** The last step of every hourly run that delivered its verdict pings
a heartbeat on Better Stack, the service that hosts the status page, at a URL kept in the repository secret
`MONITORS_HEARTBEAT_URL`. The heartbeat expects a ping every 60 minutes with 15 minutes of grace, and alerts
when none arrives within 75 minutes. A run pings whatever its checks found: a failing check alerts through the
tracking issue and the maintainers' channel, and the heartbeat only answers whether the hour was checked at
all. So a run whose first job failed, timed out or was cancelled, a run cancelled as a whole, and a run whose
channel alert was not delivered (the alert step fails then) send no ping, and the heartbeat is what alerts;
each cause alerts once, through one path. Manual and daily runs do not ping, so a person's run cannot hide a
trigger that stopped; the hourly run at 06:17 covers the daily one's hour. When the secret is unset, in a fork
or before the heartbeat exists, the step skips without failing.

The service accounts to watch come from repository variables, one per role and network and read nowhere else:
`MEDIATOR_ADDRESS_TESTNET`, `FEE_ACCOUNT_ADDRESS_TESTNET`, `MEDIATOR_ADDRESS_MAINNET` and
`FEE_ACCOUNT_ADDRESS_MAINNET`, plus `OPERATOR_ADDRESS_TESTNET` and `OPERATOR_ADDRESS_MAINNET` for the rotation
operator, which no check reads as a service account. Every check runs for each network that has a variable set. Before any check
runs, a config step compares the variables with the inventory table in §1 and with the `ACCOUNTS` list of the
published `stellar.toml`, and fails when they disagree: a variable the table lists an address for but that is
unset, an address that differs from the table, a set variable whose row says not yet deployed, a
`stellar.toml` account that is not a configured mainnet account, or a configured mainnet mediator that
`stellar.toml` does not list, and an operator that is one of the service accounts. A key rotation therefore edits one variable and the matching row of the table,
and the run stays red until both agree. The same comparison between the table and `stellar.toml` runs in the
unit suite on every pull request.

A rotation also keeps the address it drained watched for 24 hours: each variable has an optional `_RETIRED`
counterpart (`MEDIATOR_ADDRESS_TESTNET_RETIRED` and so on) that holds the old address. A retired address is
read by the source-account and forward checks only. It is in neither the table nor `stellar.toml`, and it has
no balance floor, because the account no longer exists. A value that is not an account id, or that equals the
current address, fails the config step, and so does a retired address on a network with no operator set. Any
transaction the old key sources is a finding, reported as for the current account, so the drain itself is
sourced from the operator (see the [relay account rotation](/runbooks/rotate-relay-account)). The drain merges
the whole balance out with no forward, which the forward check would read as a payout from the account's own
balance; it reads it as the drain only when all three hold: the account is retired, the operator sourced the
transaction, and that one merge operation removed the account into the operator. The account's own effects
name the operation that removed it, and the check reads that operation, with its transaction joined, for the
destination and the source. A merge into any
other address, a merge from a transaction the operator did not sign, a merge of the current relay, and any
other debit in the same transaction are still findings, so holding the old key alone cannot reproduce the
exemption. A retired fee sponsor is read by the forward check too, because it keeps its float until the
drain: a fee bump it paid for before the switch is a fee, which Horizon reports as no effect, so any debit
other than the drain is a payout by the old key. Its fee bumps have no effect, so they cost the forward check
nothing. A retired sponsor as `fee_account` is not judged: the
window still holds the fee bumps it paid for before the switch, and the monitor has no on-chain mark of the
switch to tell them from later ones. The runbook deletes the variable once the 24 hours are over.

The source-account and forward checks read the history of the last `MONITOR_HISTORY_HOURS` hours (an
optional repository variable from 2 to 720; 168, one week, when unset), paging through Horizon 200 records at
a time, newest first. A record older than the window is no longer read, so a finding stops being reported once
the transaction behind it leaves the window, one week after it happened by default; the issue it opened stays
open until a clean run closes it, as before.

Each of those checks ends in one of three statuses, which it writes as a step output for the report job:

- **finding**: a key was used or an account paid out. Only this pages `@everyone`, and it does so on every
  hourly run it persists, whatever else in the same check could not be read.
- **incomplete**: nothing fired, but something was not read: a list hit the 25-page cap inside the window, a
  Horizon request failed or did not answer within 30 seconds, or an account ran out of its share of the
  check's 4-minute budget. Each account gets an equal share and mainnet is read first, so a flood on one
  account, a free testnet one included, cannot spend the time another account needs. The records read
  before the stop are still judged, and an account that fails does not stop the next one.
  A read that stopped inside a transaction leaves that transaction out rather than judging half of it (a
  forward's payment read without the merge before it would read as a payout). An incomplete read opens or
  updates the issue and alerts the channel without the mention, like a balance finding; it is never clean.
  A job that times out or is cancelled, and a step that wrote no status, count as incomplete too.
- **clean**: everything in the window was read and nothing fired.

Anyone can fill a service account's history past the cap without any key, with tiny payments to it or failed
transactions that name it, which is why a full cap is not evidence of a compromise. Horizon offers no way to
read fewer records: the account lists take no filter by type or by source, `/payments` lists incoming credits
too and leaves out `set_options`, `change_trust` and `bump_sequence`, and failed transactions have to stay in
the read because they still carry valid signatures.

`S7.Tampering.1.M.1` reads each `verifiedLive` mainnet and testnet entry's executable hash over RPC and
compares it to the registry. Both networks run in one step, so they share one status: a finding on either
network is the job's finding. It also runs on every pull request as part of the integration suite, but the schedule is what makes
it a monitor: a contract can be upgraded during a week when nobody opens a pull request.

A failed comparison writes one of the same two statuses. A hash that differs, an entry the ledger no longer
holds, or any other wrong answer is a **finding**. A code the entry already carries as its reviewed
`announcedWasmHash` is not one, and neither is that code taken through the reference the entry carries as announced:
both were reviewed before they were applied. A read the RPC did not answer (rate-limited, timed out,
simulation queue full, unavailable or unreachable) with nothing else wrong is **incomplete**: the step waits
a minute and compares once more, and the second run is the result, so one refused request does not open an
issue. A mismatch is never retried. A comparison that is still incomplete, or that crashed or timed out, opens or updates the issue and
alerts without the mention, labelled as an incomplete read rather than a mismatch; it is never clean.

#### The re-pin pull request

A mismatch found on `main` also opens a pull request that re-pins it, one per network, for a person to review
and merge. Nothing merges it automatically: a new hash can be malicious code, and exits through the contract
stay halted until the merge. It changes the registry entry, the network's wasmlock lockfile and the changelog
of `@lumenwipe/verify`, and its description carries the interface diff and, when the RPC still has it, the
upgrade transaction and who authorized it. Its checks compare the hashes with the ledger again.

- One job reads the ledger and writes the files with no secret (`bun run wasmlock:repin`, which also works by
  hand). A second job, in the `registry-repins` environment that only `main` can use, installs nothing and opens
  the pull request with a GitHub App's token. The App trusts that job's identity (workload identity federation),
  so no key is stored. Without the variable `REPIN_APP_CLIENT_ID` the job skips. A manual run also starts it, to
  prove the App still accepts it. Neither job changes the issue or the channel message.
- The same set of hashes is proposed once. Closing the pull request without merging it rejects them. A later
  upgrade opens a new one and closes the old one, unless a person committed to it.
- A contract that now reaches its code another way (a new owner or tag) is not proposed: the description lists it when
  another contract is, and the job log always does. If a changed contract cannot be read, that network gets no
  proposal until the next run.
- The mainnet FxDAO vault's test names its hash on purpose, so its re-pin fails the checks until a person has
  decided whether the new code can be exited.

#### A second opinion: wasmlock

After the comparison, the same job runs [wasmlock](https://github.com/LumenWipe/wasmlock) in `check` mode
once per network, against `apps/api/src/config/wasmlock.json` (mainnet) and
`apps/api/src/config/wasmlock.testnet.json` (testnet), on every run (hourly, daily and manual). It reads the ledger
another way and adds two things the comparison does not have: a warning while an upgrade is announced but not
yet applied (the Aquarius two-step upgrade shows its new hash days before it applies), and a note of what an
upgrade would change in the contract's interface. The step does not alert yet. It is `continue-on-error`,
it has no secret and no token beyond the job's own `contents: read`, nothing downstream reads its result, and it
runs after the comparison whatever the comparison did, so it cannot change the comparison's result, the job's
result, the issue or the channel message. Its `fail-on` is `drift,pending,incomplete`, so the step shows as
failed (red) in the run page when it finds drift, a pending upgrade or a contract it could not read; that does
not fail the job. A red step on every run means: open the job summary. The summary has the number of contracts
that are clean, drifted, pending and incomplete, and lists the archived ones.

- **drift**: the live code hash is not the pinned one. The comparison reports the same event for the contracts
  both cover.
- **pending**: the contract announced an upgrade that has not been applied. Nothing has changed on the ledger
  yet, so the comparison says nothing; this is the early warning.
- **incomplete**: the entry could not be read or verified. It is never counted as clean.
- **archived**: the contract's ledger entry has expired and is read from the archive. Its status does not
  change (an archived contract that matches its pin is also counted clean): it cannot run or be upgraded until
  restored, and a change of hash after a restore shows as drift on the next check.

A failure of the action itself (the RPC does not answer, the install fails, the step times out after 3
minutes) shows as a failed step in the run, with the reason in its summary and annotations, and leaves the job
as the comparison decided. `archived` never fails the step.

Promotion rule: the second opinion starts alerting only after one week of runs in which it agrees with the
comparison, or in which every disagreement was understood and filed. Until then, a disagreement is read from
the run summary and recorded in an issue, and a bug in the tool is filed upstream.

`S4a.Information.1.M.1` and `S4b.Information.1.M.1` read every transaction touching each service account
inside the history window and report each one it sourced. They also read the account's operations, with each
operation's transaction joined and failed transactions included, and report each transaction in which the
account is the source of any operation, because a key can sign an operation inside a transaction someone else
sources: a `set_options` adding a signer, a `change_trust` that blocks a drain, a payment. Two shapes are not
findings. The mediator's forward is a native payment sourced by the mediator in a transaction that also merges
an account into it, which the forward check bounds by that merge. A retired account's drain is the merge into
the operator described above, in a transaction the operator sourced. The same operations list carries Soroban
authorization: a contract call sourced by anyone that moved an asset out of the account, which Horizon lists in
the account's operations as an `invoke_host_function` whose `asset_balance_changes` name the account as `from`,
is reported, because an asset contract debits a G account only on that account's own authorization (a
`transfer`, or a `transfer_from` after an `approve`). A move into the account is not, so nobody can raise the
alert by sending to it. The transactions read includes failed ones, and the relay, current or retired, as the
`fee_account` of a transaction it did not source is reported, failed or not: Horizon lists a fee bump in its
payer's transactions with the inner source as `source_account`, the payer as `fee_account` and no effect, and
the relay never pays a fee. The current sponsor as `fee_account` is every sponsored close. Each transaction is
reported once. This costs one more Horizon request per watched account and run (an operations page of 200), up
to the same 25-page cap, which is an incomplete read when it is reached. The keys check also reads the account
record: its `sequence_time` moves only when the account sources a transaction, failed or not, or bumps its
own sequence, so one inside the window is a finding even when the history read was incomplete. Every
account's record is read first, all at once and outside the history budget, with only the 30-second request
timeout, so a flood of one account's history, or of another's, cannot keep it from being read. Neither the relay's forward nor a fee bump the sponsor pays moves it: on testnet on
2026-11-18 the relay and the sponsor both had none, after forward `6065aa4a…` and fee bump `52cb1ed3…`, and the
operator, which sources its own transactions, had one. A retired account its drain removed has no record left
to read. Measured on the testnet sponsor on 2026-09-18: 8
transactions touching the account, 0 sourced from it. The mediator: 0 as well. The threshold is that
measurement, not a guess.

`S4a.Elevation.1.M.1` has two signals, both in `apps/api/scripts/monitors/service-accounts.ts`. The balance
floor reads each account's native balance from Horizon and compares it to its role's floor in
`service-accounts.ts`: the mediator's base reserve, and a provisional top-up level for the sponsor that stands
in for `S4b.Denial.1.M.1`'s balance half until real usage sets one. The forward check reads the mediator's own
effects list inside the history window, and any retired account's, groups the effects by transaction (an
effect's operation id carries its transaction), and fires when a transaction debited the account more XLM
than it credited it (a credit of another asset does not count against an XLM debit), which is the only way the mediator can pay out of its own balance. That is one request per 200
effects, so a flood of credits fills the cap and reads as incomplete rather than pushing the check past its
time. Measured on the testnet mediator on 2026-10-07: 6 transactions, forward equal to the
merge in every one. The current sponsor has no forward and no drain, and pays fees, which Horizon reports as no
effect, so any debit of it is a payout: the forward check reads its own effects list in the window and reports
each operation with an `account_debited` on it, whatever the operation and whoever sourced it. That is one
request per run while the sponsor has fewer than 200 effects in the window, up to the same 25-page cap; reading
the effects of each fee bump it paid for instead would cost one request per sponsored close in the window on
every scheduled run. Measured on the testnet sponsor on 2026-11-18: 2 effects in its life (its creation), none of
them a debit, and the API never makes it the sponsor of a reserve.

What these checks do not see, verified on testnet on 2026-11-18:

- Any Soroban authorization that moves no asset-contract balance (an `approve`, a `mint` or admin call on a
  contract the key controls, any `require_auth` on another contract), signed by a service key. Horizon lists
  it in neither the account's transactions nor its operations, and it has no effect. A failed
  `invoke_host_function` lists no balance change either, so a contract call that tried to debit the account
  and failed is not seen. It stays invisible until
  it is spent: a `transfer_from` against the allowance is a debit, reported by the keys check and, for the
  relay and the sponsor, by the forward check.
- A retired sponsor paying the fee of a fee bump between the switch and the drain. It spends the float on
  fees only, and ends with the drain: after it the account no longer exists and cannot pay.
- A fee is not an effect, so the current sponsor's fee bumps for something that is not a close are not judged
  here: `S4b.Elevation.1.M.1` is not yet a live check.
- A use of a key buried under a flood. Someone who holds a key can use it and then, within the same hour, fill
  the account's history past the cap; the next run reads only the flood and reports an incomplete read, which
  alerts without `@everyone`. The `sequence_time` read still pages for a transaction the key sourced, and the
  balance floor still fires on a drain, but a use as an operation source or through Soroban authorization
  stays an incomplete read until someone reads the history by hand.

A finding opens a GitHub issue, assigned rather than merely labelled, and posts to the team channels the
maintainers watch. A check that did not report success, whether it failed, was skipped behind a failed config
step, was cancelled, or never ran, counts as a finding: a check that did not run never reads as clean. A
suspected key compromise (a service-key or forward check whose status is `finding`) pings `@everyone`; a
registry or balance finding, an incomplete read, and a recovery do not, so the ping keeps its meaning. The
two service-key checks and the forward check post again on every run they keep reporting a finding,
because a suspected key compromise is worth repeating; a registry or balance finding, or an incomplete read,
posts once, then gets one comment a day on the issue (from the 06:00 UTC run or a `daily` dispatch), so the channel
stays readable. A failing check also fails its own step and the service-account job, so the run shows which
check found something without opening the issue; the remaining checks still run. The next run in which
every check is clean, the registry comparison included, closes the issue and posts the recovery: the next
run, or a manual one. A finding the webhook cannot
deliver fails the run itself, so a missing or revoked webhook shows up as red rather than as silence.

### Provider contract check

`.github/workflows/provider-contract.yml` runs daily at 05:00 UTC and on demand from the Actions tab. For each
provider in the configured Horizon-compatible list, on testnet and on mainnet, it asserts the routes, fields and
headers the API reads: the account (`subentry_count`, `flags`, signers, thresholds, sequence, balances, data and
sponsorship counts), offers by seller and by sponsor, claimable balances by claimant and by sponsor, accounts by
sponsor, account operations, strict-send paths and asset statistics by issuer, that an unknown account answers 404,
and `Latest-Ledger` on the three routes a snapshot is judged by and on the asset statistics, which a round takes
only from the account's ledger or a later one. Every record of a list by sponsor has to name the
sponsor asked for, because the API counts no other. The records come from what each network currently holds, not
from pinned fixtures, so a testnet reset cannot break it. An account that pays for others is found among the
holders of the network's USDC, a list the API itself does not read. Mainnet is read as a read-only fixture. The
Horizon check sends GET requests only: it never signs, submits or writes.

A failure opens one issue, assigned to the maintainer, posts once to the private channel, and comments on later
runs. The next clean run closes it and posts the recovery. A line saying `no answer` is an outage or a rate limit,
so re-run before treating it as drift. Any other line is a change the API has to absorb: update the read and its
conformance check, or move that provider out of the list.

Findings name a provider by network and list position (`testnet provider 1 of 2`), never by URL or hostname,
because these logs and issues are public and a hostname can name a vendor or carry a key. The check reads the list
from the `PATH_ROUTING_API_*` repository secrets, which mirror the API's configuration, header variables included
for up to three positions. Without them it checks the public endpoints and the run carries a warning, so a green
run on that warning says nothing about the deployed list.

The same workflow's `soroswap` job asks the Soroswap API for a real mainnet quote and swap (10 USDC to XLM for a
large third-party holder, whose balance and sequence are only read), and holds those bytes to the API's own
conversion guard and the contract registry: `apps/api/tests/integration/soroswap-conversion.integration.test.ts`
and nothing else. It is here rather than on pull requests because the aggregator can be upgraded, and the Soroswap
API can change what it builds, without any change to this repository: the 2026-11-23 aggregator upgrade refused
every aggregator conversion until the guard learned the 0-bps partner the API now names. It only quotes and
builds, and never signs or submits. Its key is `SOROSWAP_API_KEY` in the `soroswap-readonly` GitHub environment,
whose deployment branches are limited to `main`, so neither a pull request nor a fork can reach it. Without the
key the test skips itself and the run carries a warning, so a green run on that warning says nothing about
Soroswap. A failure reaches the same issue and channel as the provider lines, as its own status line.

### Upstream metrics and dependency health

The API counts `requests`, `rate_limited`, `timeouts`, `server_errors`, `failovers` and `unavailable` for each
upstream (`rpc`, `horizon`, `paths`, `defi`, `indexer`, `soroswap`, `xbull`, `xoxno`) on each network. Every HTTP attempt
counts, retries included, because each one spends quota. Soroswap is reached through its SDK, so only its
`requests` and `rate_limited` are counted, one per quote or build. Over RPC,
`unavailable` is counted per attempt and again when a whole provider list is exhausted, so it is not comparable
with the Horizon figure.

The counts are buffered in memory and written to Firestore at most once a minute while requests arrive, and once
on SIGTERM, so they survive a restart and scale-to-zero. A crash loses at most the last minute. The write runs
inside a request rather than on a timer, because Cloud Run throttles CPU between requests; `/health*` never
triggers one. To read them, open `upstreamUsage/{YYYY-MM-DD}` in the `lumenwipe-api` Firestore database:
`counts.<network>.<upstream>.<metric>` is that UTC day's total. There is no API route for them. Without
`FIRESTORE_PROJECT_ID` they stay in memory, like usage metering. After a write, at most once an hour per
instance, the API sums the month's `requests` against each provider's monthly budget and logs a warning for each
budget at 70 percent or more, which a log-based alert picks up; the budgets, their sources and the alert are in
[Provider quotas](/runbooks/provider-quotas).

`upstreamRateLimitHits` and `defiDegradedFallbackCount` on `/health` are since-start values for one process:
they reset on every cold start, and exist for compatibility.

`GET /health/dependencies` reports `state`, `latencyMs`, `lastSuccessAt` and `lastErrorClass` per upstream. Each
row is a separate cached and coalesced probe: 60 seconds for RPC and Horizon, 300 seconds for path finding, which
spends third-party quota, and 1,800 seconds for the DeFi position provider, whose free tier is the smallest quota.
Probes run only when the route is called. An RPC or Horizon probe uses a connection the API already has open, when
there is one, and asks once more when that one is gone. So it says that the provider answers, and not that it takes
new connections. With a provider list, `degraded` means some of its providers answered. The body holds fixed values
only, never a hostname, key or balance. Do not point a startup or liveness probe at it: `/health` stays
dependency-free, and `/health/deep` stays the cheap RPC check.

Every access log line carries `upstreamCalls`, the attempts that request made per upstream, so the cost of an
analyze and of each build round can be read from the logs. An attempt that an analysis and a plan share
counts for the one that sent it. The line also carries `upstreamMs`, the milliseconds the
request waited on each of `horizon`, `paths`, `defi`, `indexer`, `soroswap`, `xbull`, `xoxno` and `rpc.<method>` (a fixed list of JSON-RPC methods, any
other as `rpc.other`), and in `rpc.paced` the milliseconds its RPC calls waited for their turn before they were sent. Each value is the summed wall-clock time of that key's calls, so concurrent calls can add up
to more than the request's `latencyMs`. A request that waited for the call of another one counts that wait, its turn
included, under the call's own key. One that waited for another's whole read of the account's positions counts none.
`defi` is how long the request waited until it had OctoPos's answer or went on without it. That is next to nothing when
the answer was there before the request needed it, and when the process still knew that OctoPos does not track the
account. In the second case `upstreamCalls` has no `defi`.

### Status page probes

A hosted status page, on a provider other than the ones that run the API and the web app, probes from outside
our network once a minute. Each component has three states: operational, degraded and outage.

| Group        | Component                                | What the probe checks                                                                                                                  |
| ------------ | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| LumenWipe    | API                                      | `GET /health` answers `200`. It is dependency-free, so it proves the process is up, not that a close works                             |
| LumenWipe    | Web app                                  | `GET /api/health` on the web answers `200`; it asks the API's `/health` with a 2.5 s budget and is cached for 10 seconds               |
| LumenWipe    | Docs and playground                      | Each site's home page answers `200`                                                                                                    |
| LumenWipe    | Account analysis and planning            | `GET /health/user-path` answers `200`: a read-only analyze and plan of one fixed public mainnet account, with no signing and no submit |
| Dependencies | Stellar RPC, per network                 | The `rpc` row of that network in `GET /health/dependencies`; the row is down when every provider of that network is down               |
| Dependencies | Horizon-compatible provider, per network | The `horizon` row of that network in `GET /health/dependencies`; the row is down when every provider of that network is down           |

There is no indexer row.

`GET /health/user-path` runs the code the keyed analyze and plan routes run, in process, with no API key, for
the latency lab's mainnet baseline account. Its body holds fixed values only: `status` (`ok`, `failed`,
`fixture_missing`), `network`, `checkedAt`, and for each of `analyze` and `plan` a `result`, an `errorClass`
and `latencyMs`. It answers `503` when a step failed. `errorClass` is `upstream` or `timeout` when a provider
is at fault, which the rows of `/health/dependencies` then confirm, `rate_limited` when a provider refused us
and every read to it is held until its `Retry-After` passes, and `internal` when the API itself is. The
two steps run at the same time, each as a request of its own with the 40 second deadline a keyed request
has, so the check fails only when a request would, and the route answers within 44 seconds. The status page
waits up to 60 seconds for that answer and opens an incident only after a failure holds for two minutes. A verdict is cached for 300 seconds, or 60 seconds after a failure, and callers that arrive
during a run share it: polling starts at most one run per period, whoever polls. A run makes about 27 Stellar RPC,
8 Horizon and 4 StellarIndex requests. Both steps share one OctoPos request, not made again for 1,800 seconds, so each
running instance asks OctoPos about once in that time. The [provider budgets](/runbooks/provider-quotas) allow for all of it.
A run writes its upstream counts to the store before it answers. The route is not rate limited, not metered
and not part of the availability indicator.

If the fixture account is ever merged, the route answers `200` with `status: "fixture_missing"`, because a
missing account is not a failure of the service, and each run logs the fixed message
`user-path probe fixture account not found` at `ERROR` severity. A log-based alert on that message is the
signal to replace the fixture in `apps/api/src/health/user-path-probe.ts`.

A dependency outage shows on its own row and does not mark the API as down. No startup or liveness probe points
at `/health/deep`, `/health/dependencies` or `/health/user-path`. Each row shows its
history day by day since its probe started, with the share of that period in which the probe passed. That figure
is the pass rate of one outside probe, counted from the day the probe was created. It is not the availability
indicator of [service levels](/service-levels#status), which publishes nothing until 30 days of measurement
exist.

The site banner reads the page's summary through the web's `/api/status` route, server-side, cached for 60
seconds, with a 3 second budget and no redirects followed. It names the close-flow components that are degraded or
down and links to the page. It shows nothing when everything is operational, when `STATUS_SOURCE_URL` is unset
(the default) or not `https`, and when the status host cannot be read, so it never reads as an all-clear.

`STATUS_SOURCE_URL` points at the status page's own JSON, which the route maps onto its summary: a row is
matched to a close-flow component by its name on the page, so the docs and playground rows are dropped. Downtime
is shown as an outage and maintenance as degraded, and a row the page does not monitor is left out. A component
listed twice, or with a status the route does not know, shows nothing at all. Only a component and its state
leave the route: no name, explanation, uptime figure or history from the page does.

## 5. What happens when an alert fires?

| Monitor ID              | Severity | Response                                                                                                                                                                                                                                           | Owner       | Status                                          | Last reviewed |
| ----------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | ----------------------------------------------- | ------------- |
| `S4a.Elevation.1.M.1`   | High     | Notify the maintainers; verify the mediator's funding policy; investigate the forward that preceded the drop. [Incident response](/runbooks/incident-response); if the key is suspect, [rotate the relay account](/runbooks/rotate-relay-account). | Maintainers | Active (scheduled hourly)                       | 2026-10-07    |
| `S4a.Spoofing.1.M.1`    | Critical | Notify the maintainers; [rotate the relay account](/runbooks/rotate-relay-account); the mediator rotates without a client change, by design.                                                                                                       | Maintainers | Planned                                         | 2026-09-17    |
| `S4a.Information.1.M.1` | Critical | [Rotate the relay account](/runbooks/rotate-relay-account) immediately; audit every transaction it signed.                                                                                                                                         | Maintainers | Active (scheduled hourly)                       | 2026-10-07    |
| `S4b.Elevation.1.M.1`   | High     | Notify the maintainers; disable the sponsored-fee endpoint ([incident response](/runbooks/incident-response#first-fifteen-minutes)); audit the inner transactions sponsored.                                                                       | Maintainers | Planned                                         | 2026-09-17    |
| `S4b.Denial.1.M.1`      | Medium   | Top up the sponsor ([drained fee sponsor](/runbooks/drained-sponsor)); review the per-key rate limit against the observed rate.                                                                                                                    | Maintainers | Balance active (scheduled hourly); rate planned | 2026-10-07    |
| `S4b.Information.1.M.1` | Critical | [Rotate the fee sponsor](/runbooks/rotate-fee-sponsor) immediately; audit every transaction it paid for.                                                                                                                                           | Maintainers | Active (scheduled hourly)                       | 2026-10-07    |
| `S7.Tampering.1.M.1`    | High     | Re-verify the contract against the protocol's own release, then review and merge the re-pin pull request the monitor opened, or write it with `bun run wasmlock:repin`. Exits resume when the merge deploys.                                       | Maintainers | Active (scheduled hourly)                       | 2026-09-18    |

**Status is honest, not aspirational.** Five monitors are Active, all on the hourly schedule (best effort, see how the live ones run): the registry hash comparison,
the two service-key checks, the mediator's balance-and-forward check and the sponsor's balance floor.
Two are Planned, and each is waiting on something specific rather than on effort. `S4a.Spoofing.1.M.1` and
`S4b.Elevation.1.M.1` have to decode a transaction's operations to judge its shape, which is more than a
scheduled query does. `S4b.Denial.1.M.1`'s rate half needs a baseline that does not exist until there is
real usage to measure.

A heartbeat alert from Better Stack means no hourly run delivered its verdict for 75 minutes, not that a
check found something. Open the workflow's run list: no run in that hour means the trigger did not fire or
GitHub dropped it, and a red or cancelled run says which job stopped it. Start a run from the Actions tab;
until one completes, nothing the monitors watch is known to be clean for that window.

The live service-account checks watch the testnet and mainnet mediator and sponsor listed in §1, each through
its repository variable. The config step fails until the variables, the rows in §1 and, for the mainnet
mediator, `stellar.toml` agree.

## 6. Did we do a good job?

- **Does every threat have a monitor, or a recorded reason it cannot be watched on-chain?** Yes. The two
  signing-key surfaces and the exit-adapter surface have monitors; surfaces 1, 2, 3, 5 and 6 are recorded in
  §3 as having no distinguishable on-chain effect, with the controls that do cover them named.
- **Is every threshold grounded in a baseline?** Five of seven are grounded in a baseline of zero, which is
  exact: these are events that never occur in normal operation. `S4b.Denial.1.M.1`'s rate threshold is
  explicitly deferred until there is 30 days of real usage to set it from, rather than guessed now.
- **Does every monitor have a response, an owner and a status?** Yes, in §5.
- **Have any monitors fired?** Yes, once, and as designed. The registry comparison reported Aquarius's
  upstream upgrade on 2026-10-03 and kept reporting until the entries were re-verified against mainnet and
  updated; exits against those pools halted at the registry gate in the meantime. The service-key checks
  report zero sourced transactions for both accounts, and the forward check zero over-payments. Each check
  was also run against a condition that must fail (an account that does source transactions, a floor above
  the balance), to confirm it fails when it should rather than passing because it never looks.
- **Are the addresses current?** Verified 2027-01-02: every service account listed in §1 resolves on Horizon on
  its network. Each sponsor is confirmed as `fee_account` on a transaction: the testnet one on the transaction
  linked in §1, the mainnet one on
  [`abcce5a6…`](https://stellar.expert/explorer/public/tx/abcce5a64117b493a5b4dc8bd60c0d2d84c1f6ef2efbef845f1a5e54c0b2b08d).
  The mainnet rotation operator has no address because that account is not deployed yet.
- **Any threats that only surface off-chain?** Yes, and they are the majority - see §3. That is a
  consequence of the non-custodial design rather than a gap in this plan: there is no pooled balance to
  watch, because there is no pool.

## 7. Maintenance

Revisit whenever the contracts, the addresses or the threat model change, and at every release milestone. The
concrete triggers: a new entry or a bumped `validUntil` in `contract-registry.json`, a mediator or sponsor
key rotation, a new signing key of any kind, and the deployment of the mainnet rotation operator.
