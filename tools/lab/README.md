# Latency lab

A command-line tool, run by a person on their own machine, that measures how long the LumenWipe API takes to
answer. No workflow runs it (`tests/no-workflow.test.ts` fails one that does), and no credential is kept in this
repository.

- `measure` sends requests that only read: it never signs and never moves funds.
- `load` ramps read-only testnet requests against a separate load-test service, to find the concurrency
  one instance can take.
- `e2e` closes a disposable account for real, and only behind the guards listed below.
- `submitter` prototypes a testnet account that pays the fees of contract-account cleanup calls, and
  measures what that costs and how it fails.

Results are written to the lab folder on the machine that ran the tool. They are not committed to this
repository.

## The lab folder

Everything the lab reads or writes lives in `~/.lumenwipe/lab/`, or the folder named by `LUMENWIPE_LAB_HOME`.
The lab refuses a folder, key file or results path that resolves inside a repository checkout. It also refuses
a key file or `config.json` that anyone other than its owner can read (`chmod 600`).

```
~/.lumenwipe/lab/
  config.json        optional for measure, required for e2e
  keys/api-key       production API key (or set LUMENWIPE_LAB_API_KEY)
  keys/source.secret e2e only: the disposable account's secret
  keys/submitter.secret submitter only: the disposable testnet submitter's secret
  results/<time>/    table.md and results.json for each run
```

`config.json`, with every field optional:

```json
{
  "productionUrl": "https://api.lumenwipe.com",
  "local": { "env": { "STELLAR_RPC_MAINNET": "https://..." } },
  "e2e": {
    "sourceSecretFile": "keys/source.secret",
    "destinations": ["G..."],
    "balanceCapXlm": 20,
    "horizon": { "testnet": "https://horizon-testnet.stellar.org" }
  }
}
```

`local.env` accepts only provider endpoints and their keys: `STELLAR_RPC_*`, `PATH_ROUTING_API_*`, their
`*_HEADER_NAME_*` / `*_HEADER_VALUE_*` pairs, `OCTOPOS_API_URL_MAINNET`, `OCTOPOS_API_KEY` and
`SOROSWAP_API_KEY`.

## measure

```bash
bun run lab measure                                   # production and local, testnet and mainnet
bun run lab measure --target local --network testnet  # no API key needed
bun run lab measure --runs 11 --rounds 3 --scenario analyze-dense,plan
```

Each scenario sends `--runs` requests (5 to 11, 5 by default) per round, one at a time, for `--rounds` rounds
(1 by default), with `--pause-ms` between requests (300 by default). The first request of a round is **cold** and the rest are **warm**. The table reports the p50
and p95 of each, using nearest rank, so every figure is a measured value, with the number of samples
behind it: with one round, cold is a single request.

- **`--target production`** (black box) calls `productionUrl` with the key from `LUMENWIPE_LAB_API_KEY` or
  `keys/api-key`, and refuses to start without one. The key is sent only as `Authorization: Bearer` and is
  never written anywhere. The lab cannot choose which instance answers, so a cold request there is the first
  of the round, not necessarily a cold start.
- **`--target local`** (white box) builds the API (`--no-build` skips that step). For every round of every
  scenario it starts a fresh `node apps/api/dist/main.js`, the runtime production uses, so a cold request
  really is the process's first. The process:
  - runs in an empty temporary folder, so it reads no `.env.local` or other env file;
  - gets only the environment the lab sets: the public providers (or `local.env`) and a throwaway API key
    that exists only for that run;
  - listens on a free port on all interfaces for the length of the round.

  The public providers rate-limit bursts, which shows as 503 `service_unavailable` in the statuses column;
  `--pause-ms` spaces the requests. Without `OCTOPOS_API_URL_MAINNET` in `local.env`, a mainnet plan reports
  that DeFi positions are unconfirmed, as any API without the position indexer would, so `transactions` is
  refused with 422 on mainnet.

  The lab waits for `/health` before measuring, so the local `health` scenario is never cold.

  A preload records each upstream call the API makes, with its kind and RPC method or Horizon route, and
  never its URL, host or headers. The second table breaks each scenario down into those calls and the API's
  own time: the request time with no upstream call in flight, which for `plan` and `transactions` is plan
  and transaction building.

Scenarios run on each selected network. They read public accounts of known shapes (listed in
`src/scenarios.ts`). A fixture that has disappeared, for example after a testnet reset, is reported as
missing.

| Scenario           | What it measures                                                                   |
| ------------------ | ---------------------------------------------------------------------------------- |
| `health`           | The process alone, with no upstream call                                           |
| `analyze-baseline` | Analysis of an account with no sub-entries                                         |
| `analyze-dense`    | Analysis of an account with hundreds of sub-entries (Horizon enumeration)          |
| `analyze-token`    | Analysis of an account holding a Soroban token outside the curated lists           |
| `analyze-defi`     | Mainnet only: analysis of a DeFi position (position indexer or `getLedgerEntries`) |
| `allowances`       | Allowance discovery                                                                |
| `paths`            | A conversion path lookup                                                           |
| `plan`             | `POST close/plan`                                                                  |
| `transactions`     | `POST close/transactions`: an unsigned build, nothing signed or submitted          |

Before writing any file, the lab checks its text. It refuses to write a header name, a key of a known shape,
or any key or provider value it was given.

## e2e

```bash
bun run lab e2e --target local --network testnet --destination G...           # dry run
bun run lab e2e --target local --network testnet --destination G... --submit  # closes the account
```

The account is the one whose secret is in `e2e.sourceSecretFile`. By default the run is dry: it analyzes,
plans, builds the first round and checks every transaction with `@lumenwipe/verify`, then stops without
signing.

`--submit` closes the account and cannot be undone. It refuses to run unless all of the following hold:

- `--network` is given. There is no default.
- The destination is valid, is not the source, and appears exactly in `e2e.destinations`.
- The source, read from Horizon and never only from the API being measured, holds at most the cap of native
  balance: 100 XLM, or lower if `balanceCapXlm` sets one.
- The source has its own key as its only signer on Horizon, and the API's read of the balance, signers and
  thresholds agrees with Horizon's.
- The plan has no blocker and asks for no decision beyond acknowledging the destination.
- A person at a terminal types `CLOSE` followed by the last six characters of the source. Input from a pipe
  is refused.

Every transaction is checked by `@lumenwipe/verify` before it is signed. After the close, the run confirms on
Horizon that the source account is gone. Each step's time is written to `results/e2e-<time>/e2e.json`.

## load

`load` finds how many requests one API instance can have in flight before it slows down or its providers
refuse it. It reads testnet only, with the `analyze-baseline`, `analyze-dense`, `analyze-token` and `plan`
scenarios in turn: no flag selects mainnet or a scenario that builds transactions.

It runs only against a separate Cloud Run service named `lumenwipe-api-loadtest`, or an API on this
machine. Production, its domain and any revision tag on it are refused. That service runs the image
production serves, with production's CPU, memory and instance limits, but its own environment: testnet
providers, a throwaway key, no Firestore and no secrets. A revision of the production service would not do,
because a deploy that changes the environment changes it for every later revision.

The ramp holds 1, 2, 4, 8, 16, 32 and then 64 requests in flight. Each stage lasts 60 seconds or 200
requests, whichever comes first. The run stops early at the first sustained upstream refusal: at least 5
percent of responses are `503` (the API's answer when a provider refuses or fails) in two consecutive
10-second windows. A `429` from the API's own rate limit, or a fixture that no longer exists, also stops
it. Whatever happens, it sends at most 1,500 requests in 10 minutes, each waiting at most 45 seconds.
1,500 requests reach a few thousand to about 30,000 upstream calls, all on free public testnet endpoints.

The report gives each stage's p50 and p95, statuses and throughput. It names the stage where p95 first
reaches twice the one-in-flight p95, and the highest stage below that with no sustained refusal. Results go
to `results/load-<time>/` in the lab folder.

Set up the service, run the ramp, then delete everything it used. Run it off-peak, because the public
testnet providers also serve the production API's testnet traffic:

```bash
REGION=us-central1
PROJECT=$(gcloud config get-value project)
SERVING=$(gcloud run services describe lumenwipe-api --region "$REGION" --format=json \
  | jq -r '.status.traffic[] | select(.percent == 100) | .revisionName')
IMAGE=$(gcloud run revisions describe "$SERVING" --region "$REGION" --format='value(status.imageDigest)')

# A throwaway key, never printed: the lab reads it from its folder, the service from a private file.
umask 077
mkdir -p ~/.lumenwipe/lab/keys
openssl rand -hex 32 | tr -d '\n' > ~/.lumenwipe/lab/keys/load-api-key
ENV_FILE=$(mktemp)
{
  printf 'API_KEYS: "load=%s"\n' "$(cat ~/.lumenwipe/lab/keys/load-api-key)"
  printf 'THROTTLE_LIMIT: "1000000"\n'
  printf 'STELLAR_RPC_TESTNET: "https://soroban-rpc.testnet.stellar.gateway.fm,https://soroban-testnet.stellar.org"\n'
  printf 'PATH_ROUTING_API_TESTNET: "https://horizon-testnet.stellar.org"\n'
  printf 'STELLAR_RPC_MAINNET: "https://mainnet.sorobanrpc.com"\n'
  printf 'PATH_ROUTING_API_MAINNET: "https://horizon.stellar.org"\n'
} > "$ENV_FILE"

# An identity with no roles, and a private service: only callers with run.invoker reach it.
gcloud iam service-accounts create lumenwipe-loadtest --display-name "API load test (temporary)"
gcloud run deploy lumenwipe-api-loadtest --region "$REGION" --image "$IMAGE" \
  --service-account "lumenwipe-loadtest@$PROJECT.iam.gserviceaccount.com" \
  --env-vars-file "$ENV_FILE" --no-allow-unauthenticated \
  --min-instances=0 --max-instances=1 --concurrency=1000 --cpu-throttling --cpu=1 --memory=512Mi \
  --execution-environment=gen1 --cpu-boost --timeout=300
rm -f "$ENV_FILE"

URL=$(gcloud run services describe lumenwipe-api-loadtest --region "$REGION" --format='value(status.url)')
LUMENWIPE_LAB_ID_TOKEN=$(gcloud auth print-identity-token) bun run lab load --url "$URL"

gcloud run services delete lumenwipe-api-loadtest --region "$REGION" --quiet
gcloud iam service-accounts delete "lumenwipe-loadtest@$PROJECT.iam.gserviceaccount.com" --quiet
rm -f ~/.lumenwipe/lab/keys/load-api-key
```

`--concurrency=1000` lets the ramp, not the platform, decide how many requests are in flight. The key can
also come from `LUMENWIPE_LAB_LOAD_KEY`. Against a local API (`http://127.0.0.1:<port>`) no identity token
is needed.

## submitter

```bash
bun run lab submitter init                                              # writes keys/submitter.secret
bun run lab submitter --network testnet --destination G...              # 3 samples, 3 channel accounts
bun run lab submitter --network testnet --destination G... --samples 5 --channels 4
```

`submitter` prototypes a testnet account that pays the fees of contract-account (`C...`) cleanup calls. A
call arrives in the `{ func, auth }` shape: the subject account signs its authorization entry, and the
submitter rebuilds the transaction with itself as source, simulates it, applies the gates below, signs and
submits. It is a measuring tool for testnet only: no API route, no web page and no mainnet code path uses it.

`init` writes a new key to `submitter.secretFile` (`keys/submitter.secret` by default), readable by its owner
only, and prints its address. Send that address testnet XLM, no more than the float cap, before a run. The
key is disposable and lives in the lab folder only.

`config.json` takes a `submitter` section, with every field optional except `destinations`:

```json
{
  "submitter": {
    "secretFile": "keys/submitter.secret",
    "destinations": ["G..."],
    "rpc": [
      "https://soroban-testnet.stellar.org",
      "https://soroban-rpc.testnet.stellar.gateway.fm"
    ],
    "floatCapXlm": 100,
    "perSubjectCalls": 40,
    "perSubjectFeeXlm": 10,
    "runFeeXlm": 25,
    "feeCapsXlm": { "plain": 0.05, "persistent": 0.3 }
  }
}
```

### What a run does

1. Checks that every RPC provider reports the testnet passphrase, that the code it deploys is live on
   testnet, that the submitter holds no more than the float cap, and that the destination exists.
2. Deploys fresh instances of OpenZeppelin stellar-contracts v0.8.0 builds already installed on testnet:
   the multisig smart account (Wasm `c514d35e...`), its ed25519 verifier (`60e8798d...`) and its simple
   threshold policy (`f72a11de...`). Two smart accounts share one ed25519 signer, a key that exists only in
   memory for the run: the subject, and a second account used as a destination that has no balance yet.
   It asks the subject's own `auth_digest` for the digest of a random payload and stops unless it equals
   the digest the tool signs. It then moves 5 XLM into the subject and adds one context rule per sample,
   each with two extra signers and the threshold policy, so the removals below have something to remove.
3. Fee per call class: each sample runs `approve` for 0, `remove_signer`, `remove_policy`,
   `remove_context_rule`, a `transfer` to the stated `G...` destination and one to the second smart account
   (the first of those creates a balance entry).
4. Sequence contention: the same number of independent calls as there are channel accounts, all at once,
   first from the submitter alone, then one per channel account. Channel accounts are opened by the
   submitter with 3 XLM each and pay their own fees. A call refused at submission is built again and
   retried.
5. Refusals: one call that each gate from 1 to 5 must refuse, with the submitter's balance before and after.
6. Races: two removals of the same signer simulated before either lands; one signed entry used in two
   transactions, and then a third time; an entry that expires between its simulation and its submission.
7. Approvals until the subject's call budget refuses one, which stops the run.

Whatever happens, including a refusal or an error, the run then moves the smart accounts' balances back to
the submitter and merges every channel account into it, and reports anything it could not. The contracts it
deployed stay on testnet until their entries expire.

### The gates

Each refuses before the submitter signs or sends anything:

1. The simulation in enforce mode succeeds on every configured provider.
2. The transaction carries exactly one address-credential entry, for the subject, whose invocation tree
   equals the tree the tool built. The check is the API's own (`apps/api/src/lib/stellar/auth-entry.ts`).
3. The invoked contract is the subject running the allowed account build (`remove_context_rule`,
   `remove_signer`, `remove_policy`), or the Stellar Asset Contract of an asset the run declares, by its
   testnet contract id (`approve` for 0 of the subject's own balance, `transfer` of it to a stated
   destination).
4. The total fee the simulation asks for is under the cap of the call's class: calls that create a
   persistent ledger entry and calls that do not. The default caps come from a run on 2026-12-04
   (protocol 30): the most a plain call was charged was 335,589 stroops (`remove_policy`, about
   0.034 XLM), and the persistent call (the first `transfer` to a new holder) 222,698 stroops. So
   `plain` is 0.05 XLM and `persistent` 0.3 XLM. A removal creates no entry, but it rewrites and
   extends the account's storage and pays rent comparable to a creation, about 0.02 XLM.
5. The entry's `signatureExpirationLedger` is at most 12 ledgers ahead.
6. Per-subject call and fee budgets, a per-run fee budget, and a float cap on the submitter's balance,
   checked before the first submission and again before each one. An exhausted budget stops the run.

### Guards

- `--network testnet` is required, and any other network is refused. The passphrase every provider reports
  is checked before anything is sent.
- The key file and `config.json` must live outside the checkout and be readable by their owner only.
- The float cap is at most 100 XLM: the config can lower it, never raise it.

### Results

`results/submitter-<time>/table.md` and `results.json` hold the fee split of every sample (inclusion,
resource and rent, from each transaction's result and meta), the contention figures, every refusal, every
race outcome, the testnet ledger and protocol version, the Wasm hashes and contract ids, and the hash of every
transaction sent. No key is written: the files are checked for secrets before they are written.

### What it does not do

It never runs on mainnet, never holds a key outside the lab folder, never serves calls from anyone but the
person running it, and never retries a call refused by a gate. It does not deploy or upload code other than
the builds named above: when a testnet reset removes them, a run stops, and they can be built again from
OpenZeppelin stellar-contracts v0.8.0 with `stellar contract build` and installed with
`stellar contract upload`, provided the resulting hashes match.
