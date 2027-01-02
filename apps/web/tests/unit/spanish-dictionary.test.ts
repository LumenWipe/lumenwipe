import { describe, expect, test } from "bun:test";
import { isValidElement, type ReactNode } from "react";
import { ADDRESS } from "@/lib/i18n/messages/address";
import { BLOG } from "@/lib/i18n/messages/blog";
import { COMMON } from "@/lib/i18n/messages/common";
import { FAQ, type FaqFacts } from "@/lib/i18n/messages/faq";
import { FOOTER } from "@/lib/i18n/messages/footer";
import { HERO } from "@/lib/i18n/messages/hero";
import { HOW_IT_WORKS } from "@/lib/i18n/messages/how-it-works";
import { LANDING } from "@/lib/i18n/messages/landing";
import { LEGAL, type LegalLinks } from "@/lib/i18n/messages/legal";
import { NAV } from "@/lib/i18n/messages/nav";
import { NOT_FOUND } from "@/lib/i18n/messages/not-found";
import { SECURITY } from "@/lib/i18n/messages/security";
import { SECURITY_REPORTS } from "@/lib/i18n/messages/security-reports";
import { SITE } from "@/lib/i18n/messages/site";
import { nodeText } from "@/lib/site/node-text";
import { ALLOWANCES } from "@/lib/i18n/messages/app/allowances";
import { ANALYZE } from "@/lib/i18n/messages/app/analyze";
import { API_KEYS } from "@/lib/i18n/messages/app/api-keys";
import { COSIGN } from "@/lib/i18n/messages/app/cosign";
import { DECISIONS, type Holding } from "@/lib/i18n/messages/app/decisions";
import { DESTINATION } from "@/lib/i18n/messages/app/destination";
import { ENTRY } from "@/lib/i18n/messages/app/entry";
import { EXECUTE } from "@/lib/i18n/messages/app/execute";
import { NOTICES } from "@/lib/i18n/messages/app/notices";
import { PLAN } from "@/lib/i18n/messages/app/plan";
import { RECEIPT } from "@/lib/i18n/messages/app/receipt";
import { REVIEW } from "@/lib/i18n/messages/app/review";
import { SHELL } from "@/lib/i18n/messages/app/shell";
import { STEP_LABELS } from "@/lib/i18n/messages/app/steps";
import { UI } from "@/lib/i18n/messages/app/ui";
import type { CosignArtifactErrorCode } from "@/lib/cosign/artifact";
import { COSIGN_REFUSED, COSIGN_UNAVAILABLE } from "@/lib/cosign/merge";
import { REFUSED as STATION_REFUSED } from "@/lib/cosign/station-checks";
import { REVOKE_ALLOWANCE_VERIFICATION_ERROR_CODES } from "@/lib/stellar/verify-revoke-allowance";

// The sections the navigation, footer, 404, landing, FAQ, security and how it works pages read, and
// what the landing's own components read (the hero, the registry sentences, the trust statements,
// the reserve figures), and the sections of the close app (lib/i18n/messages/app).
const SECTIONS: Record<string, { en: unknown; es: unknown }> = {
  "app-allowances": ALLOWANCES,
  "app-analyze": ANALYZE,
  "app-api-keys": API_KEYS,
  "app-cosign": COSIGN,
  "app-decisions": DECISIONS,
  "app-destination": DESTINATION,
  "app-entry": ENTRY,
  "app-execute": EXECUTE,
  "app-notices": NOTICES,
  "app-plan": PLAN,
  "app-receipt": RECEIPT,
  "app-review": REVIEW,
  "app-shell": SHELL,
  "app-steps": STEP_LABELS,
  "app-ui": UI,
  address: ADDRESS,
  blog: BLOG,
  common: COMMON,
  faq: FAQ,
  footer: FOOTER,
  hero: HERO,
  "how-it-works": HOW_IT_WORKS,
  landing: LANDING,
  legal: LEGAL,
  nav: NAV,
  "not-found": NOT_FOUND,
  security: SECURITY,
  "security-reports": SECURITY_REPORTS,
  site: SITE,
};

// Values a Spanish reader sees in English on purpose: brand and product names, and protocol terms
// and loanwords that wallets, explorers and the Stellar docs show in English
// (docs/contributing/localization.mdx).
const SAME_IN_SPANISH = new Set([
  "GitHub",
  "LumenWipe",
  "Stellar",
  "Soroban",
  "XLM",
  "Lumens",
  "DeFi",
  "trustline",
  "blockchain",
  "Blog",
  "Playground",
  "Legal",
  "data entry",
  "data entries",
  "signer",
  "signers",
  "trustlines",
  "relay account",
  "Relay account",
  "testnet",
  "mainnet",
  "Trustlines",
  "Data entries",
  "Data entry",
  "Signer",
  "Offer",
  "Vault",
  "APY",
  "bytes",
  "byte",
  "Memo",
  "Token",
]);

// Words spelled the same in both languages.
const SAME_WORD = new Set(["no"]);

/** Whether `value` holds nothing but those names, numbers and separators. */
function onlyNames(value: string): boolean {
  if (SAME_WORD.has(value)) return true;
  const names = [...SAME_IN_SPANISH].sort((a, b) => b.length - a.length);
  const rest = names.reduce((left, name) => left.split(name).join(" "), value);
  return /^[\s\d.,·:()-]*$/.test(rest);
}

// Terminal output and code identifiers in the 404 console, which stay as a program prints them, the
// names of the services the security and how it works pages' network layers read, and the RPC
// methods, operations and close phases the how it works page names as code.
const CODE = new Set([
  "not-found.consoleTitle",
  "not-found.command",
  "not-found.failure",
  "not-found.infoLabel",
  "security.layers.network.sub",
  "security.disclosure.policyLink",
  "how-it-works.loop.steps.reread.note",
  "how-it-works.loop.steps.verify.note",
  "how-it-works.plan.opLabel",
  "how-it-works.plan.steps.analyze.op",
  "how-it-works.plan.steps.signers.op",
  "how-it-works.plan.steps.data.op",
  "how-it-works.plan.steps.offers.op",
  "how-it-works.plan.steps.defi.op",
  "how-it-works.plan.steps.convert.op",
  "how-it-works.plan.steps.trustlines.op",
  "how-it-works.plan.steps.merge.op",
  "how-it-works.relay.nodes.merge",
  "how-it-works.relay.nodes.payment",
  "how-it-works.resume.phases",
  "how-it-works.architecture.rows.network.sub",
]);

const accent = (text: string): ReactNode => text;
const element: ReactNode = "LINK";
const legalLinks: LegalLinks = {
  terms: element,
  privacy: element,
  email: element,
  stats: element,
  securityPolicy: element,
  license: element,
};

/** FAQ facts with the exchange close live or not, and with or without testnet-only exits. */
function faqFacts(exchangeLive: boolean, testnetOnlyExits: string): FaqFacts {
  return {
    keyStatement: "KEY",
    checkStatement: "CHECK",
    serverKeysIntro: "INTRO",
    serverKeys: [{ name: "NAME", statement: "STATEMENT", scope: "" }],
    verifySourceUrl: "https://example.com/verify.ts",
    newTab: "NEW TAB",
    exchangeLive,
    liveExits: "Blend",
    testnetOnlyExits,
    testnetOnlySentence: "TESTNET ONLY",
    minimumBalance: "1",
    perItem: "0.5",
  };
}

// Arguments for each function in the sections, so its Spanish sentence is read, not only its
// reference. A function with no entry here fails the walk.
const CALLS: Record<string, unknown[][]> = {
  "blog.readingTime": [[1], [4]],
  "blog.playVideo": [["Demo"]],
  "footer.copyright": [[2026]],
  "hero.console.progress": [[3, 6, "8.50"]],
  "hero.input.reassurance": [[element]],
  "hero.input.playground": [[element]],
  "hero.estimate.about": [["12.50"]],
  "hero.estimate.range": [["10.00", "12.50"]],
  "hero.estimate.blockers": [[0], [1], [3]],
  "hero.estimate.assumptions.unquoted": [[1], [2]],
  "hero.estimate.assumptions.unconvertible": [[1], [2]],
  "hero.estimate.announcement": [["10 to 12 XLM", "Nothing.", "Caveat"]],
  "hero.estimate.readAt": [["12:00"]],
  "faq.items": [[faqFacts(true, "")], [faqFacts(false, "Aquarius")]],
  "how-it-works.relay.body": [[accent]],
  "how-it-works.plan.steps.data.body": [["0.5"]],
  "how-it-works.plan.steps.trustlines.body": [["0.5"]],
  "landing.description": [[true], [false]],
  "legal.updated": [["4 December 2026"]],
  "legal.terms.sections": [[legalLinks, { forwardTolerance: "0.01" }]],
  "legal.privacy.sections": [[legalLinks]],
  "landing.problem.body": [["1", "0.5"]],
  "security.lede": [["KEY", "CHECK"]],
  "security.openSource": [[element, element]],
  "security.fees.network": [["100", "0.00001"]],
  "security.fees.relay": [["200"]],
  "security.build.deployed": [[element]],
  "security.disclosure.body": [[element, element, element]],
  "landing.hero.headline": [[accent]],
  "landing.stats.asOf": [["Nov 2026", element]],
  "landing.problem.truths.exchanges.body": [[1]],
  "landing.faq.stillCurious": [[element]],
  "site.list": [[["Alpha", "Beta", "Gamma"]]],
  "site.protocolExits": [["Blend"]],
  "site.testnetOnly": [[["exchange closes", "Blend exits"]]],
  "site.trust.scope": [["Testnet only"]],
  "site.numbers.reserveValue": [[1, 0.5]],
  "site.numbers.example.trustlines": [[1], [4]],
  "site.numbers.example.offers": [[1], [2]],
  "site.numbers.example.dataAndSigner": [
    [1, 1],
    [2, 3],
  ],
  "site.numbers.heroOutcome": [
    [{ minimum: 1, perItem: 0.5, defiLive: true }],
    [{ minimum: 1, perItem: 0.5, defiLive: false }],
  ],
  "site.metadata.blogName": [["LumenWipe"]],
  "site.structuredData.positionExits": [["Blend and Aquarius"]],
};

const CONTEXTS = ["analyze", "review", "execute", "wallet", "generic"] as const;
const SNAPSHOT_PROBLEMS = ["unreadable", "otherVersion", "otherAccount", "nothingSaved"] as const;
const COSIGN_FILE_CODES: CosignArtifactErrorCode[] = [
  "too_large",
  "not_json",
  "unknown_field",
  "missing_field",
  "duplicate_field",
  "wrong_type",
  "unknown_format",
  "unknown_version",
  "unknown_direction",
  "wrong_direction",
  "unknown_network",
  "invalid_account",
  "invalid_envelope",
  "fee_bump",
  "request_signed",
  "response_unsigned",
];

const HOLDING: Holding = { code: "AQUA", balance: "410.25", fromExit: false };
const FROM_EXIT: Holding = { ...HOLDING, fromExit: true };
const ONE_OR_MORE = [[1], [3]];

// The close app's functions, with arguments like the ones the app passes.
const APP_CALLS: Record<string, unknown[][]> = {
  "app-ui.copy.button": [["issuer address"]],
  "app-ui.copy.copiedStatus": [["issuer address"]],
  "app-ui.copy.failedStatus": [["issuer address"]],
  "app-ui.closeTargets.bytes": ONE_OR_MORE,
  "app-decisions.intro.left": [[0], [1], [3]],
  "app-decisions.asset.outcome.convert": [["12.5"]],
  "app-decisions.asset.outcome.transfer": [["AQUA"]],
  "app-decisions.asset.outcome.transferMerge": [["AQUA"]],
  "app-decisions.asset.outcome.checking": [["AQUA"]],
  "app-decisions.asset.refused.destination_lacks_trustline": [["AQUA"]],
  "app-decisions.asset.refused.destination_not_authorized": [["AQUA"]],
  "app-decisions.asset.refused.destination_limit_too_low": [["AQUA"]],
  "app-decisions.asset.refused.transfer_destination_missing": [["AQUA"]],
  "app-decisions.asset.refused.destination_requires_memo": [["AQUA"]],
  "app-decisions.asset.refused.generic": [["AQUA"]],
  "app-decisions.asset.refused.failed": [["AQUA"]],
  "app-decisions.asset.waysOut": [["AQUA"]],
  "app-receipt.headline.paymentLink": [["Coinbase"]],
  "app-receipt.headline.relayNote": [["Coinbase"]],
  "app-entry.form.takeWallet": [["GABC…WXYZ"]],
  "app-entry.wallet.checking": [["GABC…WXYZ"]],
  "app-entry.wallet.stale": [["GABC…WXYZ"]],
  "app-entry.wallet.connected": [["GABC…WXYZ"]],
  "app-entry.wallet.confirmNetwork": [["Testnet"]],
  "app-entry.resume.resume": [["1 of 3 steps confirmed"]],
  "app-entry.resume.progressSteps": [
    [1, 1],
    [1, 3],
  ],
  "app-entry.resume.progressTransactions": ONE_OR_MORE,
  "app-plan.summaries.signers": ONE_OR_MORE,
  "app-plan.summaries.sponsorships": ONE_OR_MORE,
  "app-plan.summaries.data": ONE_OR_MORE,
  "app-plan.summaries.offers": ONE_OR_MORE,
  "app-plan.summaries.claims": ONE_OR_MORE,
  "app-plan.summaries.positions": ONE_OR_MORE,
  "app-plan.summaries.pools": ONE_OR_MORE,
  "app-plan.summaries.assets": ONE_OR_MORE,
  "app-plan.summaries.trustlines": ONE_OR_MORE,
  "app-plan.signerWeight": [[1]],
  "app-plan.sponsored.trustline": [["USDC"]],
  "app-plan.sponsored.poolShare": [["GABC…WXYZ"]],
  "app-plan.sponsored.offer": [["123"]],
  "app-plan.sponsored.data": [["config"]],
  "app-plan.sponsored.owner": [["GABC…WXYZ"]],
  "app-plan.unreadablePosition": [["Blend", "timeout"]],
  "app-plan.poolShares": [["10"]],
  "app-plan.poolRetired": [["1.5", "AQUA"]],
  "app-plan.poolAtLeast": [["1.5", "AQUA"]],
  "app-plan.trustlineBalance": [["10"]],
  "app-plan.issuerAddress": [["USDC"]],
  "app-plan.positions.asCollateral": [["2.00"]],
  "app-plan.positions.apy": [["3.99", true]],
  "app-plan.positions.supply": [
    ["Blend", "XLM", false],
    ["Blend", "XLM", true],
  ],
  "app-plan.positions.borrow": [["Blend", "XLM"]],
  "app-plan.positions.lp": [["Soroswap", "42"]],
  "app-plan.positions.stake": [["Phoenix", "7"]],
  "app-plan.positions.cdp": [["FxDAO", "USD", "100", "40"]],
  "app-analyze.view.jump": ONE_OR_MORE,
  "app-analyze.view.undo.restored": ONE_OR_MORE,
  "app-analyze.view.undo.cleared": ONE_OR_MORE,
  "app-analyze.view.undo.kept": ONE_OR_MORE,
  "app-analyze.reasons.blockers": ONE_OR_MORE,
  "app-analyze.reasons.open": [["2 assets"]],
  "app-analyze.reasons.openKinds.asset": ONE_OR_MORE,
  "app-analyze.reasons.openKinds.claim": ONE_OR_MORE,
  "app-analyze.reasons.openKinds.confirmation": ONE_OR_MORE,
  "app-analyze.reasons.unquoted": [["AQUA"]],
  "app-analyze.reasons.left": ONE_OR_MORE,
  "app-analyze.chips.needs": [[2]],
  "app-analyze.estimate.unquoted": ONE_OR_MORE,
  "app-analyze.estimate.includesReserve": [["1"]],
  "app-analyze.estimate.flagged": ONE_OR_MORE,
  "app-analyze.estimate.uncomputedExits": [["the Blend position in CABC…WXYZ"]],
  "app-analyze.estimate.exitName": [["Blend", "CABC…WXYZ"]],
  "app-analyze.estimate.exitsJoin": [[["one", "two"]], [["one", "two", "three"]]],
  "app-analyze.leaveAck.value": [["12.50"]],
  "app-analyze.leaveAck.title": [["Blend CABC…WXYZ", "about $12.50"]],
  "app-analyze.leaveAck.instead": [["Blend"]],
  "app-analyze.resumed.title": [["1 Nov 2026, 09:30"]],
  "app-analyze.resumed.recentActivity": [
    [1, "1 Nov 2026, 09:30"],
    [3, "1 Nov 2026, 09:30"],
  ],
  "app-decisions.asset.legend": [["AQUA"]],
  "app-decisions.asset.clawback": [["AQUA"]],
  "app-decisions.asset.transfer": [[HOLDING], [FROM_EXIT]],
  "app-decisions.asset.transferNotice": [["AQUA"]],
  "app-decisions.asset.transferField": [["AQUA"]],
  "app-decisions.asset.transferPlaceholder": [["AQUA"]],
  "app-decisions.asset.issuer": [[HOLDING], [FROM_EXIT]],
  "app-decisions.asset.swap": [[HOLDING], [FROM_EXIT]],
  "app-decisions.asset.noQuoteBody": [["AQUA"]],
  "app-decisions.asset.sent": [[HOLDING], [FROM_EXIT]],
  "app-decisions.asset.returned": [[HOLDING], [FROM_EXIT]],
  "app-decisions.asset.swapped": [[HOLDING], [FROM_EXIT]],
  "app-decisions.asset.swapEstimate": [["10.5", "9.8"]],
  "app-decisions.asset.dustBody": [[HOLDING], [FROM_EXIT]],
  "app-decisions.asset.noRouteBody": [[HOLDING], [FROM_EXIT]],
  "app-decisions.token.highImpact": [["12.5"]],
  "app-decisions.token.disagreement": [["Soroswap", "10", "xBull", "8"]],
  "app-decisions.token.convert": [["10", "TKN"]],
  "app-decisions.token.quote": [["10", "9", "Soroswap"]],
  "app-decisions.token.impact": [["1.5"]],
  "app-decisions.token.confirm": [["10", "TKN", "9"]],
  "app-decisions.token.transfer": [["10", "TKN"]],
  "app-decisions.token.leave": [["10", "TKN"]],
  "app-decisions.token.contractAddress": [["TKN"]],
  "app-decisions.claim.legend": [
    ["10", "USDC", null],
    ["10", "USDC", "GABC…WXYZ"],
  ],
  "app-decisions.claim.claimDetail": [["10", "USDC"]],
  "app-decisions.claim.addTrustline": [["USDC"]],
  "app-decisions.claim.addTrustlineDetail": [["10", "USDC"]],
  "app-decisions.claim.unreadable": [["10", "USDC"]],
  "app-decisions.claim.noTrustlineBody": [["USDC"]],
  "app-decisions.claims.bulkResult": [
    [1, "USDC", true],
    [2, "USDC", false],
  ],
  "app-decisions.claims.answered": [[1, 3]],
  "app-decisions.claims.group": [
    ["USDC", null],
    ["USDC", "GABC…WXYZ"],
  ],
  "app-decisions.claims.count": ONE_OR_MORE,
  "app-decisions.claims.total": [["20", "USDC"]],
  "app-decisions.claims.own": ONE_OR_MORE,
  "app-decisions.claims.list": ONE_OR_MORE,
  "app-destination.memoTypeServed": [["Example"]],
  "app-destination.typeMismatch": [
    ["Example", "id", "text"],
    ["Example", "text", "id"],
  ],
  "app-destination.bytes": [[5, 28]],
  "app-destination.requiresMemo": [["Example"]],
  "app-destination.requiresTypedMemo": [
    ["Example", "id"],
    ["Example", "text"],
  ],
  "app-destination.rulesVerified": [
    ["2026-11-01", false],
    ["2026-11-01", true],
  ],
  "app-destination.rulesExpired": [["2026-11-01"]],
  "app-destination.memoDisputed": [["Example"]],
  "app-destination.memoProblem": [
    [{ kind: "hash" }],
    [{ kind: "id-digits" }],
    [{ kind: "id-leading-zero" }],
    [{ kind: "id-too-large" }],
    [{ kind: "text-too-long", bytes: 30, max: 28 }],
    [{ kind: "required" }],
  ],
  "app-destination.depositAddress": [["Example"]],
  "app-destination.recognized": [["Example"]],
  "app-destination.viaRelay": [["Example"]],
  "app-destination.exchangeAsWallet": [["Example"]],
  "app-destination.exchangeAsWalletBody": [["Example"]],
  "app-destination.switchToExchange": [["Example"]],
  "app-review.page.ready": ONE_OR_MORE,
  "app-review.view.amountAbout": [["12.5"]],
  "app-review.view.consent": [["GABC…WXYZ", "Testnet", "about 12.5 XLM", "GDEF…WXYZ"]],
  "app-review.hero.explorerOf": [["destination"]],
  "app-review.hero.exchangeRefused": [["Coinbase"]],
  "app-review.hero.exchange": [["Coinbase"]],
  "app-review.hero.lastChecked": [["2026-11-01"]],
  "app-review.steps.operations": ONE_OR_MORE,
  "app-review.steps.feeAbout": [["0.00001"]],
  "app-review.outcomes.convert": [["9.5"]],
  "app-review.outcomes.transferDestination": [["AQUA"]],
  "app-review.outcomes.issuer": [["10 AQUA"]],
  "app-review.outcomes.leave": [["10 AQUA"]],
  "app-review.outcomes.claimed": [["5"]],
  "app-review.outcomes.forfeit": [["10 AQUA"]],
  "app-review.outcomes.claimable": [["10 AQUA"]],
  "app-review.outcomes.issuerAddress": [["AQUA"]],
  "app-review.outcomes.contractAddress": [["TKN"]],
  "app-review.changes.stepCount": [
    [1, 2],
    [3, 2],
  ],
  "app-review.changes.transactions": [
    [1, 2],
    [3, 2],
  ],
  "app-review.changes.xlm": [["12.5"]],
  "app-review.changes.net": [["about 9 XLM", "about 10 XLM"]],
  "app-review.changes.newDecision": ONE_OR_MORE,
  "app-review.prepared.minutes": [[3]],
  "app-review.transactionCount.about": ONE_OR_MORE,
  "app-execute.wizard.moreSignatures": [[1, 2]],
  "app-execute.wizard.walletMismatch": [["GABC…WXYZ"]],
  "app-execute.wizard.multisigWeight": [[2]],
  "app-execute.wizard.perTransaction": [[1], [3], [null]],
  "app-execute.wizard.weight": [[1]],
  "app-execute.sidebar.viewTransaction": [["abcd…wxyz"]],
  "app-execute.sidebar.transactionHash": [["abcd…wxyz"]],
  "app-execute.progress.transaction": [
    [1, 2, false, "signing with your key"],
    [2, 3, true, "confirmed"],
  ],
  "app-execute.signing.needs": [[1, 1, 2]],
  "app-execute.signing.collected": [[1, 2]],
  "app-execute.signing.signedWeight": [[1]],
  "app-execute.signing.needMore": [[1]],
  "app-execute.signing.signerWeight": [["GABC…WXYZ", 1]],
  "app-execute.signing.unsatisfiable": [
    [1, false],
    [2, true],
  ],
  "app-execute.hashX.weight": [[1]],
  "app-execute.preAuth.weight": [[1]],
  "app-execute.preAuth.operations": ONE_OR_MORE,
  "app-execute.preAuth.actingAs": [["GABC…WXYZ"]],
  "app-execute.preAuth.fee": [["0.00001"]],
  "app-execute.preAuth.sequence": [["123"]],
  "app-execute.preAuth.valid": [["until 1 Nov 2026"]],
  "app-execute.cosign.seconds": [[90]],
  "app-execute.cosign.tellTail": [[90]],
  "app-execute.cosign.collected": [[1, 2]],
  "app-execute.recorded.steps": [[1, 3]],
  "app-execute.recorded.transactions": ONE_OR_MORE,
  "app-execute.recorded.interrupted": [["1 of 3 steps confirmed, as recorded in this browser"]],
  "app-receipt.groups.positions.summary": [
    [1, 1],
    [3, 2],
  ],
  "app-receipt.groups.signers.summary": ONE_OR_MORE,
  "app-receipt.groups.signers.weight": [[1]],
  "app-receipt.groups.data.summary": ONE_OR_MORE,
  "app-receipt.groups.offers.summary": ONE_OR_MORE,
  "app-receipt.groups.claims.summary": ONE_OR_MORE,
  "app-receipt.groups.assets.summary": ONE_OR_MORE,
  "app-receipt.groups.assets.transfer": [["GABC…WXYZ"]],
  "app-receipt.groups.trustlines.summary": ONE_OR_MORE,
  "app-receipt.groups.merge.viaRelay": [["GABC…WXYZ"]],
  "app-receipt.groups.merge.direct": [["GABC…WXYZ"]],
  "app-receipt.receipt.transactions": [[2]],
  "app-receipt.receipt.hashOf": [["Merge account"]],
  "app-receipt.receipt.transactionTarget": [["abcd…wxyz"]],
  "app-receipt.receipt.utc": [["2026-11-01 09:30"]],
  "app-receipt.headline.received": [["12.5"]],
  "app-receipt.completion.incomplete": [[1, 2]],
  "app-receipt.actions.viewDestinationOf": [["GABC…WXYZ"]],
  "app-receipt.actions.accountTarget": [["GABC…WXYZ"]],
  "app-receipt.history.of": [["Nov 1, 2026"]],
  "app-allowances.page.found": ONE_OR_MORE,
  "app-allowances.page.unconfirmedBody": [[["the approval event scan"]], [["one", "two"]]],
  "app-allowances.otherSource": [["indexer"]],
  "app-allowances.row.expires": [[1100000]],
  "app-allowances.revoke.explain": [["XTAR"]],
  "app-allowances.revoke.walletMismatch": [["GABC…WXYZ"]],
  "app-allowances.revoke.gone": [["CABC…WXYZ", "XTAR"]],
  "app-api-keys.panel.wallets": [[["Varial", "xBull", "Hana"]]],
  "app-api-keys.panel.unsupportedTitle": [["Albedo"]],
  "app-api-keys.panel.unsupported": [
    ["Albedo", "Varial or xBull", true],
    ["Albedo", "Varial or xBull", false],
  ],
  "app-api-keys.panel.contract": [
    ["Varial or xBull", true],
    ["Varial or xBull", false],
  ],
  "app-api-keys.panel.noAccounts": [["Varial or xBull"]],
  "app-api-keys.panel.signedInAs": [["GABC…WXYZ"]],
  "app-api-keys.panel.usage": [[3, 40]],
  "app-api-keys.panel.retired": ONE_OR_MORE,
  "app-api-keys.how.limit": [[5]],
  "app-api-keys.how.session": [[30]],
  "app-api-keys.how.rate": [[120, 60]],
  "app-api-keys.form.labelHelper": [[64]],
  "app-api-keys.form.atLimit": [[64]],
  "app-api-keys.form.overLimit": [[64]],
  "app-api-keys.form.problems.label": [[64]],
  "app-api-keys.form.problems.networks": [[5]],
  "app-api-keys.form.problems.limit": [[5]],
  "app-api-keys.form.full": [[5]],
  "app-api-keys.row.manageLabel": [["CI", "Jan 15, 2026", "aaaaaaaa"]],
  "app-api-keys.row.created": [["Jan 15, 2026"]],
  "app-api-keys.row.usage": [[3, 40, 2]],
  "app-api-keys.contract.instructions": [["CABC…WXYZ", "testnet", 1070]],
  "app-api-keys.email.codeHelper": [[6, "owner@example.test"]],
  "app-api-keys.email.resendIn": [[30]],
  "app-cosign.summary.thresholdValues": [[0, 1, 2]],
  "app-cosign.summary.feeValue": [["0.00002"]],
  "app-cosign.summary.seconds": [[90]],
  "app-decisions.claim.condition.until": [["1/15/2027"]],
  "app-execute.standing.together": [[1, 2]],
  "app-execute.operations.convert": [["5", "USDC", "1.5", "XLM", "GABC…WXYZ"]],
  "app-execute.operations.pay": [["2", "XLM", "GABC…WXYZ"]],
  "app-execute.operations.poolShare": [["XLM", "USDC"]],
  "app-execute.operations.removeTrustline": [["USDC:GABC"]],
  "app-execute.operations.trustlineLimit": [["USDC:GABC", "100"]],
  "app-execute.operations.withdraw": [["10", "abcd", "1", "2"]],
  "app-execute.operations.merge": [["GABC…WXYZ", "GDEF…WXYZ"]],
  "app-execute.operations.cancelOffer": [["5"]],
  "app-execute.operations.changeOffer": [["5", "3"]],
  "app-execute.operations.deleteData": [["note"]],
  "app-execute.operations.setData": [["note"]],
  "app-execute.operations.claim": [["0000abcd"]],
  "app-execute.operations.revokeSponsorship": [["a data entry", "GABC…WXYZ"]],
  "app-execute.operations.revokePoolSponsorship": [["abcd", "GABC…WXYZ"]],
  "app-execute.operations.unrecognized": [["bumpSequence"]],
  "app-execute.operations.call": [["transfer", "CABC…WXYZ"]],
  "app-execute.operations.noArguments": [["Call refresh on contract CABC"]],
  "app-execute.operations.arguments": [["u32 5; symbol all"]],
  "app-execute.operations.transfer": [["GABC…WXYZ", "GDEF…WXYZ", "12,345,670"]],
  "app-execute.operations.approve": [["GABC…WXYZ", "GDEF…WXYZ", "0", "500"]],
  "app-execute.operations.removeSigner": [["GABC…WXYZ"]],
  "app-execute.operations.setSigner": [["GABC…WXYZ", 2]],
  "app-execute.operations.masterWeight": [[1]],
  "app-execute.operations.thresholds": [["low 0, medium 1"]],
  "app-execute.operations.homeDomain": [["example.com"]],
  "app-execute.operations.setFlags": [[1]],
  "app-execute.operations.clearFlags": [[2]],
  "app-execute.operations.inflation": [["GABC…WXYZ"]],
  "app-execute.operations.setOptions": [["remove signer GABC"]],
  "app-execute.operations.window": [["2027-01-15 08:00:00 UTC", "2027-01-15 08:10:00 UTC"]],
  "app-execute.operations.from": [["2027-01-15 08:00:00 UTC"]],
  "app-execute.operations.until": [["2027-01-15 08:10:00 UTC"]],
  "app-review.multisig.all": [[3]],
  "app-review.multisig.atLeast": [
    [2, 3],
    [1, 1],
  ],
  "app-review.multisig.onTransactions": ONE_OR_MORE,
  "app-review.multisig.needs": [["all 3 of its keys", " for this close"]],
  "app-review.multisig.hereOnly": [[2]],
  "app-review.multisig.during": [[2]],
  "app-review.multisig.masterSigns": [["GABCDEFG…STUVWXYZ"]],
  "app-review.multisig.masterOneOf": [["GABCDEFG…STUVWXYZ", 2]],
  "app-review.multisig.masterIf": [["GABCDEFG…STUVWXYZ"]],
  "app-review.multisig.hashX": ONE_OR_MORE,
  "app-review.multisig.preAuth": ONE_OR_MORE,
  "app-review.multisig.signedPayload": ONE_OR_MORE,
  "app-notices.weightNeeded": [[{ weight: 1 }]],
  "app-notices.fallback": CONTEXTS.map((context) => [{ context }]),
  "app-notices.walletAccountMismatch": [[{ reported: "GABC…WXYZ", expected: "GDEF…WXYZ" }]],
  "app-notices.walletWrongNetwork": [[{ network: "TESTNET" }]],
  "app-notices.walletNetworkChanged": [[{ network: "MAINNET" }]],
  "app-notices.walletNetworkUnconfirmed": [[{ network: "TESTNET" }]],
  "app-notices.retrySeconds": [[{ count: 1 }], [{ count: 30 }]],
  "app-notices.retryMinutes": [[{ count: 1 }], [{ count: 5 }]],
  "app-notices.retryHours": [[{ count: 7 }]],
  "app-notices.autoRetryIn": [[{ count: 1 }], [{ count: 12 }]],
  "app-notices.reviewReset": SNAPSHOT_PROBLEMS.map((reason) => [{ reason }]),
  "app-notices.choicesReset": SNAPSHOT_PROBLEMS.map((reason) => [{ reason }]),
  "app-notices.changedAssets": [[{ assets: ["USDC", "AQUA"] }]],
  "app-notices.refused": [[{ retrySafe: true }], [{ retrySafe: false }]],
  "app-notices.lastUnconfirmed": [[{ retrySafe: true }], [{ retrySafe: false }]],
  "app-notices.confirmedSoFar": [
    [{ confirmed: 1, total: 3, closed: false }],
    [{ confirmed: 3, total: 3, closed: true }],
  ],
  "app-notices.closeNotConverged": [[{ rounds: 12, bound: 10 }]],
  "app-notices.revokeRefused": REVOKE_ALLOWANCE_VERIFICATION_ERROR_CODES.filter(
    (code) => code !== "revoke_operation_count"
  ).map((code) => [{ code }]),
  "app-notices.revokeOperationCount": [[{ count: 2 }]],
  "app-notices.mayBeOnNetwork": [[{ hash: "abcd1234" }]],
  "app-notices.cosignRefused": Object.values(COSIGN_REFUSED).map((reason) => [{ reason }]),
  "app-notices.cosignUnavailable": Object.values(COSIGN_UNAVAILABLE).map((reason) => [{ reason }]),
  "app-notices.stationRefused": Object.values(STATION_REFUSED).map((reason) => [{ reason }]),
  "app-notices.cosignFile": COSIGN_FILE_CODES.map((code) => [{ code }]),
};
Object.assign(CALLS, APP_CALLS);

const text = (value: unknown): string =>
  typeof value === "string" ? value : nodeText(value as ReactNode);

/** A function's result as the walk reads it: a list of entries (the FAQ items) entry by entry,
 *  each field as the text a reader sees, so one entry left in English is reported on its own. */
function readable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(readable);
  if (typeof value === "object" && value !== null && !isValidElement(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, readable(v)]));
  }
  return text(value);
}

/** Every way the Spanish copy at `path` is missing or still reads as the English. */
function untranslated(path: string, en: unknown, es: unknown): string[] {
  if (es === undefined) return [`${path}: missing`];
  if (CODE.has(path)) return typeof es === typeof en ? [] : [`${path}: not a ${typeof en}`];
  if (typeof en === "string") {
    if (typeof es !== "string") return [`${path}: not a string`];
    if (es.trim() === "") return [`${path}: empty`];
    return es === en && !onlyNames(en) ? [`${path}: "${es}"`] : [];
  }
  if (typeof en === "function") {
    if (typeof es !== "function") return [`${path}: not a function`];
    if (es === en) return [`${path}: the English function`];
    const calls = CALLS[path];
    if (!calls) return [`${path}: no arguments listed in CALLS`];
    return calls.flatMap((args, i) => {
      const result: unknown = en(...args);
      if (Array.isArray(result)) {
        return untranslated(`${path}#${i}`, readable(result), readable(es(...args)));
      }
      const spanish = text(es(...args));
      const english = text(en(...args));
      return spanish === "" || (spanish === english && !onlyNames(spanish))
        ? [`${path}(${String(args)}): "${spanish}"`]
        : [];
    });
  }
  if (Array.isArray(en)) {
    if (!Array.isArray(es) || es.length === 0) return [`${path}: not a list`];
    if (en.every((v) => typeof v === "string")) {
      return es.flatMap((v: unknown, i) =>
        typeof v !== "string" || v.trim() === ""
          ? [`${path}[${i}]: empty`]
          : en.includes(v) && !onlyNames(v)
            ? [`${path}[${i}]: "${v}"`]
            : []
      );
    }
  }
  if (isValidElement(en)) return [`${path}: an element, not dictionary copy`];
  if (typeof en === "object" && en !== null) {
    if (typeof es !== "object" || es === null) return [`${path}: not an object`];
    const keys = new Set([...Object.keys(en), ...Object.keys(es)]);
    return [...keys].flatMap((key) =>
      untranslated(
        `${path}.${key}`,
        (en as Record<string, unknown>)[key],
        (es as Record<string, unknown>)[key]
      )
    );
  }
  return [];
}

// Arguments that pick a sentence rather than appear in one.
const SELECTORS = new Set(["reason", "code", "context", "kind"]);

/** The strings and numbers among a call's arguments, however deep. */
function shownValues(value: unknown): string[] {
  if (typeof value === "string") return value.trim() === "" ? [] : [value];
  if (typeof value === "number") return [String(value)];
  if (Array.isArray(value)) return value.flatMap(shownValues);
  if (typeof value === "object" && value !== null && !isValidElement(value)) {
    return Object.entries(value).flatMap(([key, v]) => (SELECTORS.has(key) ? [] : shownValues(v)));
  }
  return [];
}

/** Every argument a function's English sentence shows that its Spanish sentence leaves out. */
function droppedValues(): string[] {
  const at = (path: string, locale: "en" | "es"): unknown =>
    path
      .split(".")
      .slice(1)
      .reduce<unknown>(
        (node, key) => (node as Record<string, unknown>)[key],
        SECTIONS[path.split(".")[0]!]![locale]
      );
  return Object.entries(CALLS).flatMap(([path, calls]) => {
    const en = at(path, "en") as (...args: unknown[]) => unknown;
    const es = at(path, "es") as (...args: unknown[]) => unknown;
    return calls.flatMap((args) => {
      const english = JSON.stringify(readable(en(...args)));
      const spanish = JSON.stringify(readable(es(...args)));
      return shownValues(args)
        .filter((v) => english.includes(v) && !spanish.includes(v))
        .map((v) => `${path}: drops ${v}`);
    });
  });
}

describe("the Spanish copy of the navigation, footer, 404, marketing pages and close app", () => {
  for (const [name, section] of Object.entries(SECTIONS)) {
    test(`${name}: every entry is filled and reads in Spanish`, () => {
      expect(untranslated(name, section.en, section.es)).toEqual([]);
    });
  }

  test("every value an English sentence shows is in its Spanish sentence too", () => {
    expect(droppedValues()).toEqual([]);
  });

  test("every listed call names a function the sections hold", () => {
    const at = (path: string): unknown =>
      path
        .split(".")
        .slice(1)
        .reduce<unknown>(
          (node, key) => (node as Record<string, unknown>)[key],
          SECTIONS[path.split(".")[0]!]!.en
        );
    for (const path of Object.keys(CALLS)) expect(typeof at(path), path).toBe("function");
  });

  test("the walk reports a missing entry, an English one and a shared function", () => {
    const en = { a: "Open the app", b: (n: number) => `${n} items`, c: "GitHub" };
    expect(untranslated("x", en, { a: "Open the app", b: en.b, c: "GitHub" })).toEqual([
      'x.a: "Open the app"',
      "x.b: the English function",
    ]);
    expect(untranslated("x", en, { b: (n: number) => `${n} elementos`, c: "GitHub" })).toEqual([
      "x.a: missing",
      "x.b: no arguments listed in CALLS",
    ]);
  });

  test("the walk reports one list entry left in English, field by field", () => {
    const en = () => [
      { q: "Is it safe?", a: "Yes." },
      { q: "Is it fast?", a: "Yes, in seconds." },
    ];
    const es = () => [
      { q: "¿Es seguro?", a: "Sí." },
      { q: "Is it fast?", a: "Yes, in seconds." },
    ];
    expect(untranslated("faq.items", en, es)).toEqual([
      'faq.items#0.1.q: "Is it fast?"',
      'faq.items#0.1.a: "Yes, in seconds."',
      'faq.items#1.1.q: "Is it fast?"',
      'faq.items#1.1.a: "Yes, in seconds."',
    ]);
  });
});
