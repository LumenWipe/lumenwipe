<div align="center">
  <img src="lumenwipe.png" alt="LumenWipe Logo" width="120" /><br /><br />

# LumenWipe

**Close any Stellar account cleanly and recover your locked XLM.**

Non-custodial &nbsp;·&nbsp; Client-side signing &nbsp;·&nbsp; Soroban & DeFi support &nbsp;·&nbsp; Open source

[![Web app](https://img.shields.io/badge/Web_app-lumenwipe.com-0B6E8F?style=flat-square&labelColor=1b2330)](https://lumenwipe.com)
[![Docs](https://img.shields.io/badge/Docs-docs.lumenwipe.com-3d444d?style=flat-square&labelColor=1b2330)](https://docs.lumenwipe.com)
[![Built on Stellar](https://img.shields.io/badge/Built_on-Stellar-FFFFFF?style=flat-square&labelColor=1b2330&logo=stellar&logoColor=white)](https://stellar.org)
[![License](https://img.shields.io/badge/License-Apache_2.0-30363d?style=flat-square&labelColor=1b2330)](LICENSE)

</div>

---

## Where to read next

| If you are...     | Start with                                                                                                                                                                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **A user**        | [Closing an account](docs/guides/closing-an-account.mdx), then [Recovery](docs/guides/recovery.mdx) if a close stops partway and [Troubleshooting and FAQ](docs/guides/troubleshooting-and-faq.mdx)                |
| **An integrator** | The [Quickstart](docs/integrators/quickstart.mdx), the [SDK overview](docs/sdk/overview.mdx), the [API introduction](docs/api-reference/introduction.mdx) and the [error reference](docs/api-reference/errors.mdx) |
| **An evaluator**  | [Executive summary](docs/executive-summary.md), [Technical architecture](docs/architecture.md), the [threat model](docs/threat-model.md) and [SECURITY.md](SECURITY.md)                                            |
| **A contributor** | [CONTRIBUTING.md](CONTRIBUTING.md) and [Add a protocol exit](docs/contributing/add-a-protocol-exit.mdx)                                                                                                            |

---

## What is LumenWipe?

LumenWipe is an open-source, non-custodial web app that walks you through closing a Stellar account from start to finish - automatically. It detects everything holding your account open (trustlines, DEX offers, DeFi positions, data entries, extra signers), unwinds it step by step, converts leftover tokens to XLM, and merges the account into your destination wallet or exchange address.

**The API builds every unsigned transaction; the browser verifies it against your own choices and signs it. Your private keys never leave your device.** The API holds no user keys. Its two service keys, the exchange relay account and the fee sponsor, cannot sign for your account: the relay co-signs only the forwarding payment of an exchange close, which the browser checks goes to the address you typed, and the sponsor signs only the fee-bump envelope around a transaction you already signed.

> **Status:** the classic account wind-down, Soroban & DeFi protocol exits, Soroban token conversion and the allowance inspector are built for testnet and mainnet, and each protocol exit is exercised against testnet by integration tests. Exchange (mediator) closes and sponsored fees are available on mainnet and testnet. FxDAO exits are testnet only. The public REST API, the `@lumenwipe/sdk` client and the testnet playground are live. See the [roadmap](#roadmap) for what remains.

---

## The Problem

Stellar has over **10 million accounts on mainnet**, and a large share are stale, abandoned, or locked. Two structural issues cause this:

**1. Every account locks XLM in reserve.** The minimum balance is 1 XLM (two base reserves of 0.5 XLM), and each trustline, open offer, data entry, or extra signer adds another 0.5 XLM. An account with four trustlines, two offers, one data entry, and one extra signer locks **5 XLM** that cannot be spent until each entry is individually removed.

**2. Closing an account manually is hard.** A single leftover subentry causes the final `ACCOUNT_MERGE` to fail. Users must cancel every offer, exit every DeFi position, sell every asset, remove every trustline, and clear every data entry - in the correct order - before the merge succeeds. Miss one and everything reverts.

**Exchanges compound the problem.** No major exchange supports `ACCOUNT_MERGE`. Sending remaining XLM to a CEX deposit address still leaves the 1 XLM minimum balance permanently locked. LumenWipe solves this with a shared mediator account and an atomic forwarding payment.

**DeFi users have no tool at all.** The existing demolisher has no Soroban support. Any account with a Blend loan, an Aquarius LP position, or a Soroswap pair share cannot be closed with existing tools.

---

## Architecture

The system has three layers. The trust boundary is the browser: it verifies every transaction and signs it; keys never leave the client.

![System architecture diagram](docs/diagrams/output/01-system-architecture.svg)

**Browser (trust boundary)** - The guided UI, wallet adapter, and `verify()` (the trust anchor) live in the browser. It fetches unsigned transactions from the API through a key-injecting server-side proxy, verifies each one against the user's own choices before signing, signs locally, and submits back through the API. After the user confirms the plan, the session is persisted to IndexedDB; keys are never stored.

**API service** - A NestJS service, stateless across a close with small per-process state, and the product itself: it reads account state, detects DeFi positions, quotes routes, and builds the minimal set of unsigned transactions that close an account. It holds no user keys and is not in the signing path; its two signing keys co-sign only the mediator's forward payment and pay fee-bump network fees. A fully compromised API still cannot move funds, because `verify()` refuses to sign anything that does not match the user's intent.

**Stellar network and data services** - The sources and what each is used for are described once in [architecture section 5](docs/architecture.md#5-data-sources-and-why-we-run-no-indexer).

**Key design decisions:**

- **No bespoke indexer.** Stellar RPC cannot enumerate unknown subentries, so enumeration comes from an existing provider set by configuration. Before building each round, LumenWipe cross-checks that enumeration against the ledger over RPC and refuses to build on any difference, so it never signs based on stale data.
- **Pluggable data sources.** Every read source (RPC provider, indexer, routing API, DeFi position API) is behind an adapter, so any compatible provider can be swapped in without touching the transaction logic.
- **Soroban exits are simulated before signing.** Every `InvokeHostFunction` is run through `simulateTransaction` to fill in footprint, authorization, and resource fees. The user sees the simulation result before being asked to sign.

---

## How It Works

### Execution plan

LumenWipe builds a **deterministic, ordered execution plan** from the account's live state. The same account state always produces the same plan - which makes it auditable and unit-testable. Each round is reconciled against live on-chain state, so a resumed close never double-executes a completed step. See [how closing works](docs/guides/how-closing-works.mdx#interruptions-are-safe) for when a session can resume.

![Ordered execution plan](docs/diagrams/output/06-execution-plan.svg)

| Step                            | Operation                               | Details                                                                                                                                           |
| ------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Normalize signers first**  | `SetOptions`                            | Only when no single key can sign the close: removes the other signers in a transaction of its own, so the master key alone signs every later step |
| **2. Exit DeFi positions**      | Soroban `InvokeHostFunction`            | Blend, Aquarius, Soroswap, Phoenix (unbond), FxDAO (testnet only): each exit is its own transaction                                               |
| **3. Move Soroban tokens**      | Soroban `InvokeHostFunction`            | Each token is its own transaction: every transfer first, then every conversion to XLM                                                             |
| **4. Withdraw pool shares**     | `LiquidityPoolWithdraw` / `ChangeTrust` | In a transaction before the claims: withdraws every share of each classic pool, then removes its share trustline                                  |
| **5. Claim claimable balances** | `ClaimClaimableBalance`                 | In a transaction before the close; adds a trustline first where a claim needs one                                                                 |
| **6. Normalize signers**        | `SetOptions`                            | When extra signers exist and step 1 did not run: removes them and normalizes thresholds to 0/1/1                                                  |
| **7. Revoke sponsorships**      | `RevokeSponsorship`                     | Revokes sponsorships this account provides when the owner can absorb the reserve; the rest surface as blockers                                    |
| **8. Remove data entries**      | `ManageData`                            | Clears all `ManageData` entries in batches of 100                                                                                                 |
| **9. Cancel DEX offers**        | `ManageSellOffer` / `ManageBuyOffer`    | Sets amount to 0 on all open order-book offers, freeing reserves                                                                                  |
| **10. Handle each asset**       | `PathPaymentStrictSend` / Soroban swaps | Each non-XLM balance is converted to XLM, transferred, or returned to its issuer, as the user chose                                               |
| **11. Remove trustlines**       | `ChangeTrust` (limit 0)                 | Removes all trustlines once their balances are zero, batched by 100                                                                               |
| **12. Merge account**           | `AccountMerge`                          | Direct merge, or for an exchange destination the co-signed mediator transaction, last                                                             |

Classic liquidity pool shares (CAP-38) are withdrawn in full, at minimums 1% under what the pool's reserves give when the round is built, and what the pool pays in is then handled like any other balance. A pool is refused only when it cannot be read, or when an asset's trustline is not fully authorized or has no room for the withdrawal.

### Session state machine

The close moves through an explicit state machine held in memory only. After the user confirms on the review page, IndexedDB keeps a small close record (`SessionRecord` in `apps/web/types/session.ts`): the account, destination, memo, relay flag, status, how many steps confirmed with their transaction hashes, and the hash of any submission still unconfirmed, never keys, signatures or the plan. Before that confirmation, the per-asset choices, destination and memo are kept in the tab's `sessionStorage` only, so a reload of analyze or review shows them again to check, and the plan is always built again from the account. On resume the account is re-read and a fresh plan is built for what remains, which the user reviews and signs again: confirmed work is not repeated because it is no longer on the account, and a submission that may still be pending is checked by hash first. The full rule is in [how closing works](docs/guides/how-closing-works.mdx#interruptions-are-safe).

![Demolish flow state machine](docs/diagrams/output/03-state-machine.svg)

### Signing flow

Every step follows the same pattern: the API builds the unsigned envelope → present for review → `verify()` against the user's intent → sign in browser → submit via the API → poll to confirmation → advance.

![Transaction signing flow](docs/diagrams/output/04-signing-flow.svg)

### CEX mediator flow

Exchanges don't support `ACCOUNT_MERGE`. LumenWipe routes the merge through a shared mediator account in a single atomic transaction sequence:

![Mediator flow for exchange destinations](docs/diagrams/output/09-mediator-flow.svg)

The mediator is a persistent account funded once by the operator and reused for every close. You recover essentially all of your XLM; only standard network fees apply. The API builds the transaction, `verify()` confirms the merge goes to the shared mediator, and your browser signs the merge half. The API co-signs only the mediator's forward payment, after validating the exact transaction shape, and cannot alter the destination or amount. Known exchange destinations are validated against a registry that enforces the correct memo type - a missing memo blocks submission.

Availability by network (as of 2026-12-10): the mediator flow is available on mainnet and testnet; the accounts are listed in the [monitoring plan](docs/monitoring-plan.md).

---

## Supported DeFi Protocols

LumenWipe detects and unwinds positions across the major Soroban DeFi protocols using [OctoPos](https://communityfund.stellar.org/project/octopos-defi-position-api-g6i) as the DeFi Position API.

![DeFi adapter and fallback logic](docs/diagrams/output/05-defi-adapter-fallback.svg)

| Protocol        | Position type                               | Exit mechanism                                                      |
| --------------- | ------------------------------------------- | ------------------------------------------------------------------- |
| **Classic DEX** | Order-book offers                           | `ManageSellOffer` / `ManageBuyOffer` (amount = 0)                   |
| **Classic AMM** | Pool-share trustline (CAP-38)               | `LiquidityPoolWithdraw` of every share, then `ChangeTrust` limit 0  |
| **Blend**       | Supply (bToken), borrow (dToken), backstop  | `Pool.submit` - repay then withdraw, via `@blend-capital/blend-sdk` |
| **Aquarius**    | AMM LP, AQUA rewards                        | `withdraw`, `claim` via Aquarius contracts                          |
| **Soroswap**    | AMM LP                                      | `remove_liquidity` via Soroswap Router API                          |
| **Phoenix**     | AMM LP, optional stake                      | `withdraw_liquidity`, `unbond` first if staked                      |
| **FxDAO**       | CDP vault (XLM collateral, stablecoin debt) | `pay_debt` then collateral withdrawal (testnet only, see below)     |

FxDAO has stopped operating on mainnet, so its exit is testnet only and a mainnet FxDAO position is reported as a blocker.

If the DeFi position provider is unavailable, the tool enters **degraded mode**: classic entries process normally and the user is warned to verify DeFi positions manually. The flow never silently fails or skips a position.

### Asset conversion routing

![Asset conversion and routing](docs/diagrams/output/08-asset-conversion-routing.svg)

All non-XLM balances are converted using the best available route: the Soroswap Aggregator API (which spans both Soroban AMMs and the classic SDEX), with SDEX path payments as the fallback. Every conversion is quoted, slippage-bounded, and checked in the browser before the user is asked to sign; a Soroban swap is also simulated when it is built.

---

## Security Model

LumenWipe builds transactions that drain accounts irreversibly. The security design starts from that fact.

| What                      | How it's protected                                                                                                                                                                                                                                                                                                     |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Private key**           | Never transmitted. Wallet path keeps it in the wallet; advanced secret-key mode keeps it in memory only, cleared after each signing operation                                                                                                                                                                          |
| **API-built transaction** | Verified client-side against the user's own choices before signing (`verify()`); the browser never signs bytes it did not verify                                                                                                                                                                                       |
| **Destination address**   | Full-address display, ledger existence check, and explicit confirmation before merge                                                                                                                                                                                                                                   |
| **Exchange memo**         | Required and validated for known exchange destinations - missing memos block submission                                                                                                                                                                                                                                |
| **API compromise**        | Cannot change where a payment, transfer or merge goes: `verify()` checks destinations, memos and per-asset choices against the user's own inputs before signing. Amounts, DeFi positions and quotes come from the API's reads, which the user reviews; the [threat model](docs/threat-model.md) lists what that leaves |
| **XSS**                   | Strict Content Security Policy - in production a script runs only with the per-request nonce or when loaded by one that has it (`strict-dynamic`), with no `unsafe-eval` and no `unsafe-inline` for scripts                                                                                                            |
| **Supply chain**          | Lockfile-pinned dependencies, audited in CI                                                                                                                                                                                                                                                                            |

The codebase undergoes internal security reviews as part of the development process. External security audits will be conducted when possible.

---

## Technology Stack

| Layer          | Choice                                              | Why                                                                                                      |
| -------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Web client     | Next.js, TypeScript                                 | Thin open-source client: verifies (`verify()`) and signs, no transaction-building                        |
| API            | NestJS, TypeScript, cache                           | Builds transactions; stateless across a close; own deployable, reached via a key-injecting proxy         |
| Packaging      | Bun workspaces monorepo                             | `apps/{web,api,playground}` + `packages/{sdk,types,verify}`; `@lumenwipe/sdk` is a thin API fetch client |
| Stellar SDK    | `@stellar/stellar-sdk`                              | Official SDK for classic and Soroban                                                                     |
| Wallets        | `stellar-wallets-kit` (SEP-43)                      | One interface across wallets; the enabled list is in [Supported](docs/reference/supported.mdx#wallets)   |
| Network access | Stellar RPC                                         | Live reads, simulation, submission, events                                                               |
| Enumeration    | Existing indexer, set by configuration              | See architecture section 5                                                                               |
| Routing        | Soroswap API + SDEX paths                           | Best routes across Soroban and classic venues                                                            |
| DeFi detection | OctoPos                                             | An existing DeFi Position API, behind a pluggable adapter                                                |
| State          | Zustand + IndexedDB                                 | Resumable sessions, never persists keys                                                                  |
| Testing        | Bun test runner (unit), Playwright (E2E on testnet) | Automated tests do not use mainnet; per-package CI across the monorepo                                   |

---

## Quick Start

**Requirements:** [Bun](https://bun.sh) 1.5.0 and Node.js 26.15.1, the versions in `.tool-versions`

```bash
# Clone and install
git clone https://github.com/LumenWipe/lumenwipe.git
cd lumenwipe
bun install

# Each app reads its own .env.local, copied from the .env.example next to it
cp apps/api/.env.example apps/api/.env.local   # ships API_KEYS='dev-local=abc123'
cp apps/web/.env.example apps/web/.env.local   # then set LUMENWIPE_API_KEY=abc123

# Run in development (testnet by default) - the full flow needs BOTH services
bun run dev:api      # NestJS API (localhost:3001)
bun dev              # web (localhost:3000), reaches the API through its proxy
```

Open [http://localhost:3000](http://localhost:3000). The tool defaults to Stellar testnet - no real funds are at risk while developing. [CONTRIBUTING.md](CONTRIBUTING.md#3-development-setup) has the full setup, including how to check that both services answer and the optional playground.

### Environment variables

Every variable each app reads, with whether it is required, whether it is a secret and its default, is in the [environment variable reference](docs/reference/environment.mdx), generated from the `.env.example` files.

### Running tests

```bash
# Unit tests
bun run test

# End-to-end tests (Playwright, against testnet)
bun run test:e2e

# Type check
bun run type-check
```

---

## Documentation

Full technical documentation is at [**docs.lumenwipe.com**](https://docs.lumenwipe.com).

| Document                                                           | Description                                                                                                                     |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| [Executive Summary](docs/executive-summary.md)                     | One-page overview: problem, solution, technical pillars, and roadmap                                                            |
| [Technical Architecture](docs/architecture.md)                     | Complete system design: data sources, execution plan, Soroban & DeFi integration, mediator flow, security, testing, and roadmap |
| [Community & Communications](docs/community-and-communications.md) | Building in the open, update cadence, decentralized social channels, and post-launch maintenance                                |
| [Diagram sources](diagrams/)                                       | All 9 diagrams: Python/Graphviz generator, Mermaid context copies, rendered PNG/SVG exports                                     |
| [Docs home](docs/index.mdx)                                        | The documentation site's start page, with a card for each task                                                                  |
| [Threat model](docs/threat-model.md)                               | STRIDE analysis of key handling, the API's signing keys, transaction construction, the client session layer, and DeFi exits     |
| [Security remediation plan](docs/security-remediation-plan.md)     | Results of the dependency audit, static analysis, and secret scan, with a resolution or accepted-risk rationale per finding     |
| [Monitoring plan](docs/monitoring-plan.md)                         | What LumenWipe watches on the Stellar ledger and what happens when a monitor fires                                              |
| [Changelog](docs/changelog.mdx)                                    | Dated, user-visible changes and current mainnet availability                                                                    |
| [Security policy](SECURITY.md)                                     | Supported versions and how to report a vulnerability privately                                                                  |
| [Guides](docs/guides/closing-an-account.mdx)                       | Closing an account, how a close works, signing options, protocol exits, exchange closes, troubleshooting, and recovery          |
| [Use cases](docs/use-cases/overview.mdx)                           | Who closes accounts and why, from individuals to wallet and embedded-account platforms                                          |
| [Reference](docs/reference/glossary.mdx)                           | Glossary, the supported matrix, environment variables, and logging and privacy                                                  |
| [Integrators](docs/integrators/quickstart.mdx)                     | Quickstart, network differences and the mainnet checklist, limits, and the compatibility and deprecation policy                 |
| [SDK](docs/sdk/overview.mdx)                                       | The `@lumenwipe/sdk` client, `runClose`, verification, errors and versioning                                                    |
| [API reference](docs/api-reference/introduction.mdx)               | Authentication, errors, rate limits and every endpoint, plus the [error reference](docs/api-reference/errors.mdx)               |
| [Add a protocol exit](docs/contributing/add-a-protocol-exit.mdx)   | The contributor guide for a new DeFi protocol exit                                                                              |

---

## Roadmap

The project is built in three cumulative phases, each independently verifiable:

| Phase                              | Focus                                                                                                                                                                                                                                      | Status       |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------ |
| **Phase 1 - Classic wind-down**    | Signer normalization, sponsorship revocation, data entries, offer cancellation, claimable balances, classic liquidity pool withdrawal, per-asset conversion or return, trustline removal, merge, mediator flow, multisig, session recovery | **Complete** |
| **Phase 2 - Soroban & DeFi**       | DeFi position detection via OctoPos; Blend, Aquarius, Soroswap, Phoenix, and FxDAO (testnet only) exits; Soroban token conversion; allowance inspector; Soroban step simulation; sponsored fees for reserve-locked accounts (testnet)      | **Complete** |
| **Phase 3 - Production hardening** | Public REST API and TypeScript SDK, standalone `verify()` package, monitoring, complete public documentation, testnet playground, mainnet mediator and sponsor; self-assessed security reviews, UX changes from user testing               | **Complete** |

> Shipped in Phase 3: the public REST API with self-serve API keys, `@lumenwipe/sdk` and `@lumenwipe/verify` on npm, on-ledger monitors, the documentation site with API and SDK guides, the testnet playground, the mainnet mediator and fee sponsor, and UX changes from watching five people close a testnet account. The security reviews so far are self-assessed and listed in the [security posture](docs/security/posture.mdx#security-reviews); no third-party audit has been performed. Still to do: a recorded mainnet close that includes a DeFi exit. The work is in the [Phase 3 milestone](https://github.com/LumenWipe/lumenwipe/milestone/3).

---

## Community & Contributing

LumenWipe is open source from day one. The full API, web client, SDK, contract registry, and test suite are public.

| Channel                                                                     | Use                                                  |
| --------------------------------------------------------------------------- | ---------------------------------------------------- |
| [GitHub Issues](https://github.com/LumenWipe/lumenwipe/issues)              | Bug reports, feature requests, roadmap               |
| [LumenWipe Discord](https://discord.gg/5CWN5YzVzV)                          | Community chat, support, and project discussion      |
| [Matrix - #lumenwipe:matrix.org](https://matrix.to/#/#lumenwipe:matrix.org) | Project discussion (open, decentralized)             |
| [Telegram - t.me/lumenwipe](https://t.me/lumenwipe)                         | Real-time community chat, support, and announcements |

**Contributing:** open an issue or pull request. The contract and exchange registries (versioned JSON) are especially easy to contribute to - new exchange addresses and protocol contract versions are reviewed pull requests, not code changes.

**Tooling directories:** `.agents/`, `.claude/` and `.codex/` at the repository root hold the agent skills the maintainers' coding assistants load (`skills-lock.json` pins them). They are not part of the product: no app, package, build or test reads them, and CodeQL and Prettier skip their skills.

---

## License

[Apache 2.0](LICENSE) - permissive, allows reuse, includes a patent grant.

This project builds upon the open-source work of [stellar.expert/demolisher/public](https://stellar.expert/demolisher/public) by Orbit Lens.

---

<div align="center">
  <sub>
    <a href="https://lumenwipe.com">lumenwipe.com</a> &nbsp;·&nbsp;
    <a href="https://docs.lumenwipe.com">docs.lumenwipe.com</a>
  </sub>
</div>
