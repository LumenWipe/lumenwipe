# Changelog

All notable changes to `@lumenwipe/sdk` are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versioning follows
[Semantic Versioning](https://semver.org/). See [`RELEASING.md`](../../RELEASING.md) for how a
release is cut.

Versions 0.4.0 to 0.6.0 were cut in the repository but never published to npm; each says which
published release first contains it. There was never a 0.3.x release: 0.3.0 was only a working
version number before 0.4.0. Neither has a git tag.

## [Unreleased]

### Fixed

- `runClose` throws `CloseStateChangedError` when `prepare` is refused with the code
  `state_changed`, as `mediatorSign` now is when the account's balance changed after the
  transaction was built. Nothing was submitted, and nothing is asked for again: the new amount
  needs a new signature.

## [0.15.0] - 2026-12-30

### Added

- `AccountState` gains an optional `claimableBalancesUnknown`. `getAccount` sets it on mainnet when
  no provider that lists claimable balances answered: `claimableBalances` is then empty because it
  could not be read. Until one answers, `closePlan` and the close calls answer
  `service_unavailable`.
- A conversion quote's `provider`, and the `provider` a `convert_to_xlm` answer names, can be
  `"xoxno"`, XOXNO's mainnet swap aggregator. `DefiProtocol` gains the same value. Only a
  `@lumenwipe/verify` release that knows the aggregator accepts such a conversion.

### Changed

- In a decoded intent, a contract argument of type bytes is written as hex.

## [0.14.0] - 2026-12-26

### Added

- `close/plan` blockers about a transfer destination (`destination_lacks_trustline`,
  `destination_not_authorized`, `destination_limit_too_low`, `transfer_destination_missing` and
  the rest) name the `asset` and the `destination` they are about, so a client can show each one
  beside its asset. `PlanBlocker` and `PlanResponse.blockers` gain the two optional fields; every
  other blocker is unchanged.
- `AccountState` gains an optional `recentCloseActivity` (`RecentCloseActivity`: `transactions`
  and `lastAt`, or null): how many transactions in the last 7 days removed the account's own
  entries the way a close does. Informational only; it never changes a plan.
- Every API route now writes its plain-language text in the language `Accept-Language` asks for,
  `en` or `es`: plan text as before, and now transaction summaries, DeFi exit steps, network
  result messages, relay and fee-sponsor refusals, account and allowance warnings, and every error
  envelope's `message`. Without the header, or with any other language, responses are
  byte-identical to before. Error `code`s, statuses, amounts, hashes and transaction XDR never
  change with it.
- `RequestOptions.locale`: the language the API words a call's text in, sent as
  `Accept-Language`. The API answers in English or Spanish, and in English for anything else.
  Omitted, no `Accept-Language` is sent, as before.
- `ErrorCode` gains `plan_superseded`. `POST /v1/{network}/close/plan` runs one plan at a time per
  source account and answers `429 plan_superseded` to a request that a newer one for the same
  account replaced before it ran. The client never repeats it, whatever `retry` allows: the newer
  request answers for it, and repeating it would replace that one.
- `close/plan` blockers for the merge destination and for transfer destinations carry their own
  `code` instead of the generic `plan_blocker`: `destination_is_source`, `destination_is_relay`,
  `destination_is_fee_account`, `destination_missing` and `source_sequence_too_far` for the
  merge; `transfer_destination_is_source`, `transfer_destination_missing`,
  `destination_lacks_trustline`, `destination_not_authorized`, `destination_limit_too_low`,
  `destination_is_exchange`, `destination_requires_memo` and `token_destination_missing` for a
  transfer. Every one of them still blocks the close, and their messages are unchanged.

### Changed

- In the `details.problems` of a `close/transactions` 422, the merge problem code
  `destination_is_mediator` is renamed `destination_is_relay`, and the transfer problem codes
  `destination_is_source` and `destination_missing` are renamed `transfer_destination_is_source`
  and `transfer_destination_missing`, so a merge and a transfer problem never share a code. The
  error `code`s themselves (`merge_destination_unusable`, `transfer_destination_unusable`) are
  unchanged.

## [0.13.0] - 2026-11-27

### Added

- The exchange registry's signature. `ServedExchangeRegistry` gains an optional `signature`
  (`ExchangeRegistrySignature`: `format`, `sequence`, `issuedAt` and the base64 `signature`), which
  `GET /v1/config/exchange-registry` now returns. Pass the whole response to `@lumenwipe/verify`,
  which checks it against the registry keys pinned in its release. Nothing else about the response
  changes.
- Expected DeFi exit payouts. `PlanEstimate` gains an optional `exitPayouts`
  (`ExitPayoutEstimate`): for each exit target the close would run, what its exit pays in per asset
  net of repays (`ExitTargetPayout.parts`, `ExitPayoutPart`), or null when the plan could not work
  it out, plus a swap quote per paid-in classic asset for the amount held once every exit has run.
  Display only: no decision, floor or transaction reads it.

- Classic liquidity pool withdrawal. `PoolShareEntry` gains `balance` and `pool` (the pool's
  `LiquidityPoolState`: asset pair, fee, reserves and total shares, or null when it could not be
  read), `StepType` gains `"WITHDRAW_POOL_SHARES"`, and `IntentOperationBody` gains
  `liquidity_pool_withdraw` and an optional `pool` on `change_trust` for a pool share line. A close
  of an account holding pool shares now withdraws them in a round of its own instead of refusing
  with `liquidity_pool_shares_held`, which is kept for a pool that cannot be withdrawn safely.
  `Trustline` gains an optional `buyingLiabilities`, what the account's open offers are buying of
  the asset, which the API counts against a pool withdrawal's room under the trustline limit.

- Sponsorships of liquidity pool share trustlines. `SponsoredEntry` gains the additive kind
  `pool_share_trustline` (`owner` and the hex `poolId`), and the `revoke_sponsorship` operation of
  `IntentOperationBody` gains an optional `poolId` when it revokes a pool share trustline, and
  `asset`, `offerId`, `name` or `signerKey` for the entry every other revoke names. An
  account that sponsors a pool share trustline on another account now has that sponsorship
  revoked in its close, when the other account can hold the line's 2 base reserves itself,
  instead of being refused with `sponsorship_unenumerated`.

- `LumenWipeIntegratorClient.contractChallenge(network, address)` and
  `contractSession(network, { address, authorizationEntries })`: a contract account (`C...`)
  signs in for key management by signing SEP-45 style authorization entries with its own signer.
  The new `ErrorCode` `contract_sign_in_unavailable` means the server has not set this up for
  that network.
- `AllowanceSource` gains `"indexer"`: an approval the API found through StellarIndex, in the
  account's operations or a token's transfer feed. Its amount is read from the ledger like every
  other source's.
- `SorobanTokenSource` gains `"indexer"`: a token the API found in the account's received
  movements on StellarIndex. Its balance is read from the ledger like every other source's.
- `ErrorCode` gains `unsupported_address_type` (HTTP 400). The API returns it, with
  `details.addressType` of `"contract"` or `"muxed_contract"`, when an address parameter, source,
  destination, owner or transfer destination is a valid contract (`C...`) or muxed contract
  (`W...`) address, instead of the generic `invalid_address`, `invalid_source`,
  `invalid_destination`, `invalid_owner` or `invalid_addresses`. Those codes still mean the value
  is not a valid address at all. `ApiErrorCode` already accepts unknown codes, so nothing breaks
  for code that does not branch on it.

### Changed

- `LumenWipeIntegratorClient.session(...)` accepts each signed challenge once: a second exchange
  of the same challenge, including a retry after a lost response, answers 401
  `invalid_challenge`. Request and sign a new challenge to sign in again.
- `SorobanTokensResult.coverage` no longer has an `explorer` entry, and no `SorobanTokenBalance`
  lists `explorer` in `sources`: the API stopped reading the stellar.expert explorer. The value
  stays in `SorobanTokenSource`, deprecated, so code that matches on it keeps compiling.

## [0.12.0] - 2026-11-17

### Added

- `PhoenixStakePosition` gains optional `shareToken`, the pool's LP share token.
- `ExchangeRegistryEntry` gains optional `network`, set to `"testnet"` on an entry that applies
  on testnet only, as `getExchangeRegistry()` already returns it. An entry without it applies on
  every network.
- `PlanResponse.estimate` gains `feeParts` (`classicStroops`, `sorobanSimulatedStroops`,
  `sorobanBoundStroops`), which sum to `feeStroops` and say how each part of it is known. The
  type is exported as `PlanEstimate`.

### Changed

- `PlanResponse.estimate.feeStroops` counts Soroban resource fees: each DeFi exit's first
  transaction at its simulated fee when the plan could simulate it, and every other Soroban
  transaction (token swaps, token transfers, further exit transactions) at a per-transaction
  bound. It was the classic base fee alone. Each Soroban step's `estimatedFeeLumens` carries its
  share, so the steps still sum to `feeStroops`.

## [0.11.0] - 2026-11-09

### Added

- `ErrorCode` gains `account_auth_immutable`, `liquidity_pool_shares_held`,
  `subentries_unenumerated`, `sponsorship_claimable_balance_unrevocable`,
  `sponsorship_unaffordable`, `sponsorship_unenumerated` and `sponsorship_unverified`: states in which the account cannot be
  merged. Each is a plan blocker and a 422 from `close/transactions` before any transaction is
  built.

## [0.10.2] - 2026-11-08

### Fixed

- `runClose` treats a signing weight returned by `sign` that is not a finite number (`NaN`,
  `Infinity`), or a `requiredWeight` of `NaN`, as insufficient: it throws
  `InsufficientSignatureWeightError` with a resumable round instead of submitting.

## [0.10.1] - 2026-11-08

### Changed

- The default `timeout` of `LumenWipeClient` and `LumenWipeIntegratorClient` is 45000 ms instead
  of 30000 ms, longer than the API's 40-second request deadline. A slow read now ends in the API's
  typed `503` with `Retry-After` instead of `LumenWipeTimeoutError`. An explicit `timeout` still
  overrides it.

## [0.10.0] - 2026-11-08

### Added

- `CloseEngineDeps.transactionHash`, opt-in: the hash of an envelope's transaction, computed on
  your side over your own network passphrase. With it, `runClose` pins each transaction's hash
  once `verify` passes, as the new `PendingRound.approvedHash`, and checks the signed envelope and
  a resumed one against it, throwing the new `ApprovedHashMismatchError` with nothing submitted on
  a mismatch. A pinned resume whose `accumulatedWeight` already meets `requiredWeight`, for
  example after signatures from another device were added to its `xdr`, goes to `prepare` without
  calling `sign` and starts its progress events at `submitting`. Without `transactionHash`, nothing
  changes.

- `ErrorCode` gains `exchange_forward_paused`, `fee_sponsorship_paused` and `defi_exit_paused`:
  an exchange close, fee sponsorship or one protocol's exits paused on the server. Each is a plan
  blocker and a 503 from `close/transactions` before any transaction is built; the first two also
  come from the mediator co-sign and the fee-bump sponsor.

### Changed

- `mediator_not_configured` is now a plan blocker, and `close/transactions` refuses an exchange
  close with it before the cleanup round instead of after the cleanup has landed.

## [0.9.0] - 2026-11-08

### Added

- `client.batchPlan(body, network?)` for `POST /v1/{network}/close/batch-plan`: up to 20
  accounts planned into one shared destination, read-only. Retried like the other stateless
  posts. New type `BatchPlanRequest`.
- `client.getExchangeRegistry()` for `GET /v1/config/exchange-registry`, retried like the other
  reads. New types `ServedExchangeRegistry` and `ExchangeRegistryEntry`.
- `client.healthDeep()` for `GET /health/deep`. A degraded service answers 503, thrown as a
  `LumenWipeApiError` whose `body` is the `HealthDeepResponse` with `status: "error"`; it is never
  retried. New types `HealthDeepResponse` and `HealthDeepIndicator`.
- `client.getStats(network?)`, `client.getStatsFeed(network?)` and
  `client.recordMerge(txHash, network?)` for the `/v1/{network}/stats` routes. New type
  `RecordMergeRequest`.
- `LumenWipeIntegratorClient`, a separate entry point for a wallet's own API keys: `challenge`,
  `session`, `listKeys`, `createKey(token, { label?, networks? })`, `revokeKey` and `rotateKey`.
  It takes no API key and never sends one; the key calls send only the session token, and a key
  id is percent-encoded. Creating, revoking and rotating a key are never retried. New types
  `LumenWipeIntegratorClientOptions`, `IntegratorChallengeResponse`, `IntegratorSessionRequest`,
  `IntegratorSessionResponse`, `CreateIntegratorKeyRequest`, `IntegratorKeyRecord`,
  `IntegratorKeyListEntry`, `IntegratorKeyUsage`, `IntegratorOwnerUsage`, `IntegratorKeyList`,
  `IssuedIntegratorKey` and `RevokedIntegratorKey`.

- The error codes `key_network_not_allowed` (403: the API key is limited to other networks),
  `invalid_label` and `invalid_networks` (400, from `POST /v1/integrator/keys`). Types only; no
  runtime change.
- `client.closeDelivered(destination, hashes, network?)`: the XLM confirmed close transactions
  delivered to `destination`, read by the API from each transaction's ledger result. An entry
  that cannot be read as delivered comes back as `unavailable` with its `reason`, never thrown,
  and `totalStroops` is set only when every entry is `delivered`. Retried like the other reads.
- The types `CloseDeliveredResponse` and `CloseDeliveredEntry`, for
  `GET /v1/{network}/close/delivered`: the XLM confirmed close transactions delivered to their
  destination, one entry per hash, with `totalStroops` only when every entry is `delivered`.
  Types only; no runtime change.
- `runClose` takes an optional `onProgressEvent(event)`. It is told each step of the close: a
  `preparing` event before each round is fetched, then `verifying`, `awaiting-signature`,
  `submitting` and `confirmed` for each transaction, carrying `round`, `txIndex`, `txCount`,
  `covers` and `moreRoundsExpected`. Each event is a fresh object, and a callback that throws or
  rejects cannot stop the close. `onProgress` messages are unchanged. New types
  `CloseProgressEvent`, `CloseProgressPhase`, `CloseRoundProgress` and
  `CloseTransactionProgress`. `PendingRound` gains optional `round`, `txIndex` and `txCount`, set
  by `runClose`, so a resumed close keeps its numbering.
- `CloseTransactionsRequest.memoType` (`"text"` or `"id"`): the type of `memo`. A destination the
  exchange registry does not list uses it, `text` when omitted; a listed exchange keeps the
  registry's type and answers `422 invalid_memo` with `details.memoType` when another is named.
  An unknown value is `400 invalid_body` and `"hash"` is `422 unsupported_memo_type`. An id memo
  with a leading zero is now `422 invalid_memo`: the network would keep only the number. Types
  only; no runtime change.
- `PhoenixLpPosition.shareToken` and `FxdaoCdpPosition.debtToken`: the contract of the token a
  position's exit moves, read from the pool's `CONFIG` and the vault's currency. Types only; no
  runtime change.
- The types `TokenQuoteFlag` and `TokenUnquotedReason` are exported, with the error code
  `conversion_impact_not_acknowledged`. A Soroban token's `subject.quote` carries `priceImpactBps`,
  `flags` and an optional `runnerUp`; a flagged conversion is not recommended and needs its
  `conversion_impact:<contract>` decision answered `acknowledged` with the convert answer's
  `params.minAmountOut`. A token with no quote carries `subject.reason`. Types only; no runtime
  change.
- The type `ClassicConversionQuote` is exported: the `quote` a convertible classic asset's
  `asset_disposition` subject already carries (`estimatedReceive` and `minAmountOut`, in stroops).
  Types only; no runtime change.
- `runClose` takes an opt-in `reconcile` and a `prepare` step. With them, an unknown submit outcome
  is settled by the hash the client computed: the same bytes are sent again at most
  `SUBMIT_RESEND_ATTEMPTS` (2) times, then the hash is looked up, then `CloseOutcomeUnknownError`
  carries a submission to pass back as `reconcile.unresolved`. `CloseTransactionFailedError` reports
  a failure on the ledger. `resolveSubmission`, `isSubmitRefused` and `submissionClosesAccount` are
  exported. Without `reconcile`, nothing is sent twice. `client.submit` is still never retried.
- `DemolishPhase` gains `STEP_UNCONFIRMED`.
- `client.getTransaction(hash)` looks a transaction up by hash without sending anything, and
  `client.closeStatus(source)` reports a close's phase and remaining work from live state. Both
  are retried like every other read. `closed` from `closeStatus` is informational: it never proves
  that a given close finished.
- The types `SubmitPendingDetails`, `TransactionLookupResponse`, `CloseStatusResponse` and
  `CloseStatusRemaining` are exported.
- Error code `state_changed` (409) from `close/transactions` and `close/plan`: the account changed
  between the API's read and its build, so nothing was built. Plan again.
- `runClose` fetches a round refused as `state_changed` again, at most `STATE_CHANGED_REFETCHES`
  (2) times, each after waiting `STATE_CHANGED_REFETCH_DELAY_MS` (3000 ms, about one ledger
  close), since each call re-reads the account and a read provider can lag a transaction that just
  confirmed. `CloseEngineDeps.sleep` replaces the timer, for tests. If it is still refused, `runClose` throws the
  new `CloseStateChangedError`: nothing was submitted for that round, so plan again and run the
  close from the new plan.
- `CloseTransactionsRequest.planHash` and `CloseEngineDeps.planHash`: the hash of the plan the
  user reviewed. `close/transactions` answers `409 state_changed` when the account's sequence or
  the answers differ from those the plan was built from, and `400 invalid_plan_hash` when it is not a 64-character hex string. `runClose`
  sends it until the first transaction of the run confirms and never after, and does not fetch a
  round again that was refused against it.
- `getTransactions` now receives `{ planHash }`; a function that takes no argument still works.
- `AccountState.snapshotLedger`: the latest ledger the account read reflects, when the provider
  reports one.
- `ErrorCode` gains `time_bounds_required` and `transaction_expired`, returned by the mediator
  co-sign and the fee sponsor for an envelope with no expiry, too long a validity or one that has
  expired; `sponsor_source_unusable`, returned by the fee sponsor when the inner transaction is
  not the next one of an existing account; and `sponsorship_budget_exhausted` (429), returned by
  the fee sponsor once a daily budget is spent.
- `TransactionsResponse.sourceAccount`: the closing account's signers and thresholds as read at
  the start of that round, the read its transactions were built from. A transaction can remove
  signers and lower thresholds, so judge signing weight against it, with each confirmed
  `SetOptions` of the round applied on top, rather than against an earlier read.
- Error code `close_fee_balance_short` (422) and the same plan blocker: the account lacks the XLM
  above its reserve to pay the fees of the steps no sponsor can cover (Soroban rounds, the exchange
  merge, and any transaction the sponsor would not accept or when no sponsor is configured). It is
  raised before such a round is built, and the message states how much XLM to add.
- `AccountState.numSponsored`: the reserves another account pays for this one. It lowers the
  minimum balance used to judge fees.
- `CloseDidNotConvergeError`, thrown by `runClose` instead of a bare `Error` when a close cannot
  finish. It carries `rounds`, `bound` and `reason` (`round_limit` or `empty_batch`).
- Error code `claimable_balance_not_claimable_now` (422): a balance answered `claim` or
  `add_trustline_then_claim` can no longer be claimed in this close because its claim window has
  closed or has not opened. Plan again.
- Error code `claimable_balance_reserve_short` (422) and the same plan blocker: the account lacks the
  XLM above its reserve to add the trustlines a claim needs, and the message states the shortfall.
  An unanswered balance of that kind is no longer offered `add_trustline_then_claim`; its decision
  carries only `forfeit` with the shortfall in the note. Several balances of one asset need one
  new reserve.
- Error code `claimable_balances_too_many` (422) and the same plan blocker: the account holds more
  claimable balances than one read returns and the ones left unclaimed fill it, so the rest cannot
  be reached and the account is not closed.
- Optional decision `claim_bulk:forfeit_unclaimable` (type `choice`, never required), offered when
  two or more balances cannot be claimed now. Answering `forfeit_unclaimable` forfeits every such
  balance that has no answer of its own; it never touches a balance claimable now.
- Claimable-balance decision `subject.claimableFromEpoch`: when a balance is claimable later, the
  epoch seconds from which it can be claimed, otherwise null.

### Changed

- The package declares `engines.node` `>=22` (Node 18 and 20 are end-of-life and untested) and
  `sideEffects: false`, and ships its `LICENSE` (Apache-2.0) and this `CHANGELOG.md`. TypeScript
  consumers need 4.7 or later, with `moduleResolution` set to `node16`, `nodenext` or `bundler`.
- `getAccount`, `getPaths`, `getAllowances`, `revokeAllowance`, `mediatorCheck`, `mediatorSign`
  and `feeBumpSponsor` call their `/v1/{network}/...` paths. The SDK no longer calls any legacy
  unversioned path; those answer with `Deprecation` and `Sunset` headers until 2027-06-01.
  Request bodies and headers are unchanged. The network segment is percent-encoded after it is
  checked.
- `runClose` resolves with `{ mergeConfirmed }` instead of `undefined`. It is true only with
  `reconcile`, for a transaction the client parsed as a merge and saw confirmed under its own hash.
  Without `reconcile` it is always false: a caller must establish the merge itself, because `covers`
  is API metadata.
- `submit_rejected` is `422` instead of `502`, and `mediator_key_misconfiguration` is `503` instead
  of `500`. `isApiErrorCode` is unaffected; anything branching on the status is not.
- `confirmation_timeout` arrives within about 35 seconds rather than 90 and carries `details` with
  `status: "pending"` and the `hash`. It stays an error on purpose: a client that reads `hash` from
  a success must never count a pending transaction as confirmed.
- `submit_failed` carries `details.hash` once the API has tried to send.
- `mediatorSign` and `feeBumpSponsor` now refuse an envelope that does not expire within 330
  seconds. Envelopes from `close/transactions` already do; an integration that builds its own
  must set a time bound.
- Fee affordability counts the XLM held by open offers selling XLM as unavailable, as the network
  does, so a transaction that would otherwise be rejected for insufficient balance is flagged
  `needsSponsoredFee` instead.
- A transaction is flagged `needsSponsoredFee` only when the fee sponsor is configured and would
  accept its operations; otherwise the build is refused with `close_fee_balance_short`.
- The trustline reserve shortfall for a claim counts the claim round's fees as the account's own,
  since no sponsor pays for a round that opens a trustline.
- Declarations are now emitted by the TypeScript 6 compiler, so an optional parameter typed
  `unknown` (the `reason` of `CloseDidNotConvergeError`) is written `unknown` instead of
  `unknown | undefined`. The two are the same type, and no runtime code changed.
- `runClose` derives its round bound from the API's `remaining.steps` (rounds done, plus steps
  left, plus a margin of 5), recomputed every round and capped at 200, instead of a fixed 25. An
  explicit `maxRounds` still overrides it. A close with many claimable balances or token transfers
  no longer stops early.
- `runClose` stops on the first response that asks for another call but carries no transactions.
- `close/transactions` refuses (422 `claimable_balance_not_claimable_now`) instead of building the
  merge when a claimable balance still on-chain is neither answered `forfeit` nor part of the claim
  round: an answer that does not fit what the account can do with it (`claim` for a balance that
  needs a trustline, `add_trustline_then_claim` for one that does not), a balance that closed since
  the plan, or one with no answer. The bulk forfeit is not offered or applied while the ledger time
  is unknown.

- Accounts with many claimable balances close in batches. The read returns up to 1500 balances
  (it used to refuse above 1000), each claim round claims at most 100 and reports
  `requiresAnotherCall`, and the merge is only built once a read finds nothing left to claim and
  nothing beyond the read.

- A claimable balance whose own claim predicate is false at the ledger close time (an expired
  `abs_before`, a future `not(before)`, an expired `rel_before`) is no longer defaulted to `claim`.
  Its decision offers only `forfeit` with no default and states the date from which it becomes
  claimable, and it is left out of the claim round. A predicate that is about to expire within the
  transaction window counts as closed. If the ledger time cannot be read, only unconditional
  claims count as claimable.

### Fixed

- Every client method that takes a network rejects with the new `LumenWipeInvalidNetworkError`,
  with no request made, when the network is not `"mainnet"` or `"testnet"`. This includes a
  `network` client option and an empty string, which used to fall back to the default network.

## [0.8.0] - 2026-10-12

### Added

- Plan blocker and error code `route_lookup_unavailable` (retryable): the swap route lookup failed,
  so the asset was not classified. It is distinct from an asset with no route. `close/transactions`
  reports a failed lookup as 503 `service_unavailable`, and `quote_drifted` only when the route
  was confirmed gone.
- Asset decision `subject.reason`: `dust_below_minimum` when a market exists but the balance would
  receive nothing once slippage is applied. It is absent for an asset with no market.

### Changed

- Asset decision points no longer carry `default: "return_to_issuer"`. An asset with no swap route,
  or a balance too small to swap, has an empty `default` and needs an explicit answer; an
  unanswered decision is refused with `needs_decisions`. A convertible asset still defaults to
  `convert_to_xlm`. Returning an asset to its issuer is never recommended or applied automatically.
  A caller that echoed `default` back as its answer for an asset with no route is now asked for a
  decision.
- A price source answer that is not a well-formed list of routes, and a rejected lookup, is a
  failed lookup rather than "no route".

## [0.7.0] - 2026-10-12

### Added

- Closing an account that issued assets still held by other accounts now needs an explicit
  acknowledgement. `close/plan` returns a `confirmation` decision point with id
  `issuer_supply:<address>` and the counts in its `subject`, plus a plan blocker with the code
  `issuer_supply_not_acknowledged` until it is answered with the choice
  `stranding_holders_acknowledged`. `close/transactions` refuses with the same error code (422)
  without the answer.
- Error code `issuer_read_failed` (503, retry): the account's issued assets could not be read.
  It is never reported as "issues nothing".

## [0.6.0] - 2026-10-12

Not published to npm; first available in 0.7.0.

### Added

- `Trustline` gains `authorization` (`"authorized" | "maintain_liabilities" | "unauthorized"`) and
  `clawbackEnabled`. `authorized` stays and is true only when `authorization` is `"authorized"`.
  Asset decision points carry both on their `subject` when the account holds the trustline.
- Error code `trustline_maintain_liabilities_with_balance`, also the `code` of the plan blocker for
  a line its issuer limited to keeping existing offers, which holds a balance.

### Changed

- The plan blocker for an unauthorized line holding a balance now carries the stable `code`
  `trustline_deauthorized_with_balance` instead of the generic `plan_blocker`. Its message is
  unchanged.
- An account read whose credit balances omit `is_authorized` (or `is_authorized_to_maintain_liabilities`
  on a line that is not authorized) now fails with the retryable `provider_response_unusable`
  instead of reading as authorized. `close/transactions` reports it as 502 `provider_response_unusable`
  rather than a 500 `transactions_failed`.

## [0.5.1] - 2026-10-10

### Added

- `StructuredApiError.error` gains an optional `requestId`: every API error body now carries the
  id of the request, the same value as the `x-request-id` response header that
  `LumenWipeApiError.requestId` already reads. Quote it when reporting a problem. Purely additive.

## [0.5.0] - 2026-10-10

Not published to npm; first available in 0.5.1.

### Changed

- **Breaking:** `PlanResponse.execution.estimatedTransactionCount` is now `number | null`. It is
  counted with the splitter the builder packs transactions with, so it is no longer always `1`:
  an exchange destination, claimable balances, Soroban token moves and a close over 100
  operations each add transactions, and `execution.transactions` lists them with the plan steps
  each `covers`. It is `null`, with `transactions` empty, when the count cannot be known yet: a
  DeFi exit in the plan, a held token with no decision, or no destination. Anyone who reads the
  field as a number (arithmetic, `toFixed`, a `number` annotation, displaying it) must handle
  `null` first and must not show an unknown count as a figure.

## [0.4.2] - 2026-10-10

Not published to npm; first available in 0.5.1.

### Added

- `ErrorCode` gains `merge_destination_unusable`, `source_sequence_too_far` and
  `destination_read_failed`: a close whose merge destination is the closing account, a LumenWipe
  service account or an unfunded account, or whose source sequence number is beyond what the
  network accepts, is now refused with a 422 before any transaction is built; an unreadable
  destination is a retryable 503. Purely additive.

## [0.4.1] - 2026-10-10

Not published to npm; first available in 0.5.1.

### Added

- `MediatorCheckResult.registryFresh`: whether the exchange registry is inside its verification
  window, so a client learns of staleness before an exchange close is refused.

## [0.4.0] - 2026-10-10

Not published to npm; first available in 0.5.1.

### Removed

- **Breaking:** the deprecated `PlainApiError` type, and with it the `ApiErrorBody` union member.
  `ApiErrorBody` is now just `StructuredApiError`; every API error already used that envelope.

### Added

- `LumenWipeApiError` now exposes `code`, `details`, `retryAfterMs` (from `Retry-After`) and
  `requestId` (from `X-Request-Id`, when the API sends one) next to `status` and `body`, and its
  message reads `LumenWipe API error 422 destination_not_acknowledged: <message>`. A non-JSON
  upstream failure has `code: "upstream_error"`.
- `isApiErrorCode(error, code)` type guard and the `ApiErrorCode` type.
- Every client method takes a trailing `{ signal }`. A caller abort rejects with the new
  `LumenWipeAbortError`, distinct from `LumenWipeTimeoutError`.
- Opt-in `retry: { attempts, baseDelayMs }` client option, honoring `Retry-After`. Off by default;
  `submit` and `mediatorSign` are never retried.
- Every request sends `X-LumenWipe-SDK: sdk/<version>`.
- The client logs once when a call falls back to the `"testnet"` default network, and once when
  `baseUrl` is plaintext `http://` on a non-local host. Pass `network`, or a `logger`, to control
  both; `logger` replaces the default `console.warn`.
- `ErrorCode`, the closed union of every `error.code` the API can return. Purely additive;
  `StructuredApiError.error.code` stays a `string` for now.
- `StatsTotals`, `StatsFeed`, `MergeRecord`, `DailyActivity` and `RecordMergeResponse` types,
  matching the API's new public close counter: `GET /v1/:network/stats`,
  `GET /v1/:network/stats/feed` and `POST /v1/:network/stats/merges`. Purely additive; no existing
  field changed shape.
- `DefiProtocol` gains `"xbull"`: xBull Swap is now a second, mainnet-only conversion-quote
  source alongside Soroswap for the Soroban-token-to-XLM step of a close. `DecisionAnswer.params`
  gains an optional `provider?: "soroswap" | "xbull"`, pinning which provider's quote a
  `convert_to_xlm` answer was accepted from. Both are purely additive; no existing field changed
  shape.
- `BatchPlanResult` and `BatchPlanResponse` types, matching the API's new
  `POST /v1/:network/close/batch-plan` endpoint: plans a bounded list of addresses in one call,
  isolating any address that can't be read or planned safely as its own blocked result rather
  than failing the whole batch. Purely additive; no existing field changed shape.
- A headless example, `examples/headless-close.ts`, that closes a testnet account driven entirely
  through the SDK with no web UI, verifying each transaction before signing it
  (`examples/verify.ts`). Linked from the README; not part of the published package.

## [0.2.0] - 2026-09-23

### Added

- `LumenWipeClient.feeBumpSponsor()`: wraps a wind-down transaction in a signed CAP-15 fee-bump
  envelope for an account that can't pay its own fee.
- `LumenWipeClient.getAllowances()`: every live SEP-41 allowance the account has granted -
  independent of closing an account, a standalone security utility.
- `LumenWipeClient.revokeAllowance()`: builds the unsigned `approve(owner, spender, 0, 0)`
  transaction that revokes one allowance.
- `coversTargets` on a `closeTransactions` step/transaction: which step types a transaction
  confirms, for cases where one transaction covers more than one step of the same type. Additive
  and optional - absent, every step of the named types is confirmed exactly as before.

## [0.1.0] - 2026-09-07

Initial public release. `LumenWipeClient` at this point covered the core close flow only - the
fee-bump/allowance endpoints above weren't added until after this tag.

### Added

- `LumenWipeClient`: typed fetch client for `health`, `getAccount`, `getPaths`, `closePlan`,
  `closeTransactions`, `submit`, `mediatorCheck`, and `mediatorSign`.
- `runClose`: pure, dependency-injected multi-round close runner (verify -> sign -> submit,
  looping until the account is closed), with `InsufficientSignatureWeightError` for resuming a
  partially-signed transaction once more signing weight is available.
- Dual ESM + CJS build with bundled type declarations (`@lumenwipe/types` rolled into the SDK's
  own `dist/index.d.ts` via `api-extractor` - no separate type-only dependency to install).
- Configurable timeout and custom `fetch` injection, for non-browser/non-Node environments and
  testing.

[Unreleased]: https://github.com/LumenWipe/lumenwipe/compare/sdk-v0.15.0...HEAD
[0.15.0]: https://github.com/LumenWipe/lumenwipe/compare/sdk-v0.14.0...sdk-v0.15.0
[0.14.0]: https://github.com/LumenWipe/lumenwipe/compare/sdk-v0.13.0...sdk-v0.14.0
[0.13.0]: https://github.com/LumenWipe/lumenwipe/compare/sdk-v0.12.0...sdk-v0.13.0
[0.12.0]: https://github.com/LumenWipe/lumenwipe/compare/sdk-v0.11.0...sdk-v0.12.0
[0.11.0]: https://github.com/LumenWipe/lumenwipe/compare/sdk-v0.10.2...sdk-v0.11.0
[0.10.2]: https://github.com/LumenWipe/lumenwipe/compare/sdk-v0.10.1...sdk-v0.10.2
[0.10.1]: https://github.com/LumenWipe/lumenwipe/compare/sdk-v0.10.0...sdk-v0.10.1
[0.10.0]: https://github.com/LumenWipe/lumenwipe/compare/sdk-v0.9.0...sdk-v0.10.0
[0.9.0]: https://github.com/LumenWipe/lumenwipe/compare/sdk-v0.8.0...sdk-v0.9.0
[0.8.0]: https://github.com/LumenWipe/lumenwipe/compare/sdk-v0.7.0...sdk-v0.8.0
[0.7.0]: https://github.com/LumenWipe/lumenwipe/compare/sdk-v0.5.1...sdk-v0.7.0
[0.5.1]: https://github.com/LumenWipe/lumenwipe/compare/sdk-v0.2.0...sdk-v0.5.1
[0.2.0]: https://github.com/LumenWipe/lumenwipe/compare/sdk-v0.1.0...sdk-v0.2.0
[0.1.0]: https://github.com/LumenWipe/lumenwipe/tree/sdk-v0.1.0
