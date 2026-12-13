import { test, expect, type Page, type Route } from "@playwright/test";
import {
  Account,
  Asset,
  Claimant,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import {
  CLOSE_FINISHED_URL,
  enterDestinationAndBegin,
  enterSecretKey,
  enterSourceAddress,
  enterSourceAndAnalyze,
  expectSigningPanel,
  openTestnetHome,
  TESTNET_ANALYZE_TIMEOUT,
  TESTNET_STEP_TIMEOUT,
} from "./helpers/flow";
import { connectStubWallet, installWalletStub } from "./helpers/wallet-stub";
import { confirmMergeIfShown } from "./helpers/merge";
import { copy, ANY_VALUE, phrase } from "./helpers/copy";
import { DECISIONS } from "../../lib/i18n/messages/app/decisions";
import { ERRORS } from "../../lib/i18n/messages/app/errors";

// Every failure here is injected at the proxy boundary, so nothing is ever submitted and one
// funded account serves every case. What is asserted is the copy the user reads: it must be the
// plain-language mapping from lib/utils/user-error.ts, and none of the raw text the failure
// carried may reach the screen.
//
// Testnet only, per repo rules.

const FRIENDBOT = "https://friendbot.stellar.org";
const HORIZON = "https://horizon-testnet.stellar.org";

const RAW_LEAK =
  /\b(tx|op)_[a-z_]+\b|\b\w*(Error|Exception)\b|HostFunction|RPC_ERROR|\bat \S+ \(|\(\d{3}\)|LumenWipe API|Request failed|undefined|\[object/;

async function fund(pub: string): Promise<void> {
  const res = await fetch(`${FRIENDBOT}/?addr=${encodeURIComponent(pub)}`);
  if (!res.ok) throw new Error(`friendbot ${res.status}: ${await res.text()}`);
  for (let i = 0; i < 10; i++) {
    if ((await fetch(`${HORIZON}/accounts/${pub}`)).ok) return;
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  }
  throw new Error(`account ${pub} was not indexed in time`);
}

function failWith(status: number, rawMessage: string) {
  return (route: Route) =>
    route.fulfill({
      status,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "UPSTREAM", message: rawMessage } }),
    });
}

/** The visible alerts and status messages, minus Next's route announcer, which only repeats the
 *  page title. */
async function messageTexts(page: Page): Promise<string[]> {
  return page
    .locator(':is([role="alert"], [role="status"]):not(next-route-announcer *)')
    .allInnerTexts()
    .then((texts) => texts.map((t) => t.trim()).filter(Boolean));
}

// The claims no screen may make once a transaction of the close could have landed, as the
// registry in lib/journey/claims.ts reads them.
const FALSE_ONCE_SIGNING =
  /nothing (?:has been|was|is) (?:signed or )?sent|no transaction (?:has been|was) sent|account is unchanged|account is closed|account (?:successfully )?merged/i;

async function expectNoFalseClaim(page: Page): Promise<void> {
  expect(await page.locator("main").innerText()).not.toMatch(FALSE_ONCE_SIGNING);
}

async function submitOps(kp: Keypair, ops: xdr.Operation[]): Promise<void> {
  const account = (await (await fetch(`${HORIZON}/accounts/${kp.publicKey()}`)).json()) as {
    sequence: string;
  };
  const builder = new TransactionBuilder(new Account(kp.publicKey(), account.sequence), {
    fee: "1000",
    networkPassphrase: Networks.TESTNET,
  }).setTimeout(120);
  ops.forEach((op) => builder.addOperation(op));
  const tx = builder.build();
  tx.sign(kp);
  const res = await fetch(`${HORIZON}/transactions`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ tx: tx.toEnvelope().toXdr("base64") }),
  });
  if (!res.ok) throw new Error(`setup transaction failed: ${await res.text()}`);
}

async function expectPlainCopy(
  page: Page,
  expected: string | RegExp,
  raw: string,
  role: "alert" | "status" = "alert"
): Promise<void> {
  const message = page.locator(`[role="${role}"]`).filter({ hasText: expected });
  await expect(message.first()).toBeVisible({ timeout: TESTNET_STEP_TIMEOUT });
  for (const text of await messageTexts(page)) {
    expect(text).not.toMatch(RAW_LEAK);
    expect(text).not.toContain(raw);
  }
}

async function analyzeFromHome(page: Page): Promise<void> {
  await openTestnetHome(page);
  await enterSourceAddress(page, source.publicKey());
  await page.getByRole("button", { name: copy("See what's in my account") }).click();
}

let source: Keypair;
let destination: Keypair;

test.beforeAll(async () => {
  // Friendbot plus the wait for Horizon to index each account takes most of the 30 s default on
  // a slow testnet morning, and the two accounts are independent, so they are funded together.
  test.setTimeout(90_000);
  source = Keypair.random();
  destination = Keypair.random();
  await Promise.all([fund(source.publicKey()), fund(destination.publicKey())]);
});

test.describe("analyze", () => {
  test("a failing account read shows plain copy, not the API's raw message", async ({ page }) => {
    const raw = "HostFunctionError: op_underfunded at rpc.simulate (host.rs:42)";
    await page.route("**/api/testnet/account/**", failWith(500, raw));
    await analyzeFromHome(page);
    await expectPlainCopy(page, copy(/temporarily unavailable/), raw);
  });

  test("a dropped connection while analyzing reads as a connection problem", async ({ page }) => {
    await page.route("**/api/testnet/account/**", (route) => route.abort("failed"));
    await analyzeFromHome(page);
    await expectPlainCopy(
      page,
      copy(/Failed to connect to the Stellar network/),
      "net::ERR_FAILED"
    );
  });

  test("an unknown account reads as not found, not as the API's wording", async ({ page }) => {
    const raw = "AccountNotFoundError: horizon 404 at loadAccount (account.ts:9:1)";
    await page.route("**/api/testnet/account/**", failWith(404, raw));
    await analyzeFromHome(page);
    await expectPlainCopy(page, copy(/couldn't find that on this network/), raw);
  });

  test("a failing plan build shows plain copy", async ({ page }) => {
    const raw = "BuilderError: tx_bad_seq while assembling plan";
    await page.route("**/api/v1/testnet/close/plan", failWith(500, raw));
    await enterSourceAndAnalyze(page, source.publicKey());
    await expectPlainCopy(page, copy(/temporarily unavailable/), raw);
  });
});

test.describe("review", () => {
  test("a failing destination check shows plain copy", async ({ page }) => {
    // The analyze step alone may take its full testnet budget before the destination is asked.
    test.setTimeout(180_000);
    const raw = "Mediator check failed with status 500: ECONNREFUSED 10.0.0.4:5432";
    await page.route("**/api/testnet/mediator/check/**", failWith(500, raw));
    await enterSourceAndAnalyze(page, source.publicKey());

    const begin = page.getByRole("button", { name: copy(/Review the full plan/i) });
    // The destination field is on screen from the start; the button unlocks once every item is decided.
    await expect(page.getByPlaceholder(copy(/G\.\.\. \(where to send your XLM\)/))).toBeVisible({
      timeout: TESTNET_ANALYZE_TIMEOUT,
    });
    await page
      .getByPlaceholder(copy(/G\.\.\. \(where to send your XLM\)/))
      .fill(destination.publicKey());
    await page.getByRole("checkbox", { name: copy(/personal wallet, not an exchange/i) }).check();
    await begin.click();

    await expectPlainCopy(page, copy(/temporarily unavailable/), raw);
  });
});

test.describe("execute with a secret key", () => {
  async function toSigning(page: Page): Promise<void> {
    await enterSourceAndAnalyze(page, source.publicKey());
    await enterDestinationAndBegin(page, destination.publicKey());
    await expectSigningPanel(page);
    await enterSecretKey(page, source.secret());
    await page.getByRole("checkbox").check();
  }

  async function sign(page: Page): Promise<void> {
    await page.getByRole("button", { name: copy(/Sign & execute close/i) }).click();
  }

  const cases: Array<{
    name: string;
    endpoint: string;
    status: number;
    raw: string;
    copy: string | RegExp;
    role?: "status";
  }> = [
    {
      name: "simulation failure",
      endpoint: "**/api/v1/testnet/close/transactions",
      status: 422,
      raw: "simulation failed: HostFunctionError(WasmVm, InvalidAction) op_underfunded",
      copy: copy(/The close could not be completed/),
    },
    {
      name: "gateway timeout",
      endpoint: "**/api/v1/testnet/close/transactions",
      status: 504,
      raw: "upstream request timed out after 30000ms",
      copy: copy(/temporarily unavailable/),
    },
    {
      name: "busy data provider",
      endpoint: "**/api/v1/testnet/close/transactions",
      status: 503,
      raw: "UpstreamError: rate_limited at horizon (upstream-client.ts:1:2)",
      copy: copy(/busy or not answering right now\. This is not a problem with your connection/),
    },
    {
      name: "service error",
      endpoint: "**/api/v1/testnet/close/transactions",
      status: 502,
      raw: "Bad Gateway: connect ECONNREFUSED 127.0.0.1:3001",
      copy: copy(/temporarily unavailable/),
    },
    {
      name: "rate limit",
      endpoint: "**/api/v1/testnet/close/transactions",
      status: 429,
      raw: "ThrottlerException: Too Many Requests",
      copy: copy(/Too many requests/),
    },
    {
      name: "failed submit",
      endpoint: "**/api/v1/testnet/submit",
      status: 500,
      raw: "tx_internal_error: submission failed (500)",
      copy: copy(/not confirmed yet/),
      role: "status",
    },
    {
      name: "unmapped status falls back instead of leaking",
      endpoint: "**/api/v1/testnet/close/transactions",
      status: 418,
      raw: "RPC_ERROR_-32602: tx_bad_seq at Server.send (rpc.js:1:2)",
      copy: copy(/The close could not be completed/),
    },
  ];

  for (const c of cases) {
    test(c.name, async ({ page }) => {
      test.setTimeout(180_000);
      await toSigning(page);
      await page.route(c.endpoint, failWith(c.status, c.raw));
      await sign(page);
      await expectPlainCopy(page, c.copy, c.raw, c.role);
      await expectNoFalseClaim(page);
    });
  }

  test("a close the service cannot finish reads as plain copy", async ({ page }) => {
    test.setTimeout(180_000);
    await toSigning(page);
    await page.route("**/api/v1/testnet/close/transactions", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          planHash: "h",
          status: "ready",
          transactions: [],
          remaining: { steps: 2, requiresAnotherCall: true },
        }),
      })
    );
    await sign(page);
    await expectPlainCopy(page, copy(/picks up where it stopped/), "CloseDidNotConvergeError");
  });

  test("a dropped connection while building the close reads as a connection problem", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await toSigning(page);
    await page.route("**/api/v1/testnet/close/transactions", (route) => route.abort("failed"));
    await sign(page);
    await expectPlainCopy(page, copy(/check your connection and try again/), "Failed to fetch");
  });
});

test.describe("execute with a wallet", () => {
  async function toWalletSigning(page: Page, from: Keypair, to: Keypair): Promise<void> {
    await enterSourceAndAnalyze(page, from.publicKey());
    await enterDestinationAndBegin(page, to.publicKey());
    await connectStubWallet(page);
    await page.getByRole("checkbox").check();
    await page.getByRole("button", { name: copy(/Sign & execute close/i) }).click();
  }

  test("a wallet rejection reads as a declined request, not the wallet's wording", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    // Read from the wallet's code, -4, not its wording: this text says nothing about declining.
    const raw = "Request refused by the extension (0x6985)";
    await installWalletStub(page, {
      address: source.publicKey(),
      sign: { kind: "reject", code: -4, message: raw },
    });
    await toWalletSigning(page, source, destination);

    await expectPlainCopy(page, copy(/declined the request in your wallet/), raw);
  });

  test("a wallet that approves signs the close and it completes", async ({ page }) => {
    test.setTimeout(300_000);
    // Its own accounts: this close really merges, and the suite's shared source must survive it.
    const owner = Keypair.random();
    const receiver = Keypair.random();
    await Promise.all([fund(owner.publicKey()), fund(receiver.publicKey())]);
    const wallet = await installWalletStub(page, {
      address: owner.publicKey(),
      sign: { kind: "approve", keypair: owner },
    });
    await toWalletSigning(page, owner, receiver);

    await expect(page).toHaveURL(CLOSE_FINISHED_URL, { timeout: 90_000 });
    expect(wallet.signRequests.length).toBeGreaterThan(0);
    for (const request of wallet.signRequests) {
      expect(request.networkPassphrase).toBe(Networks.TESTNET);
    }
    expect((await fetch(`${HORIZON}/accounts/${owner.publicKey()}`)).status).toBe(404);
  });

  test("a wallet that never answers is given up on with plain copy, and Retry and Change wallet or key", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    // Real time keeps flowing; fastForward only jumps it past the two-minute signing timeout.
    await page.clock.install();
    const wallet = await installWalletStub(page, {
      address: source.publicKey(),
      sign: { kind: "never" },
    });
    await toWalletSigning(page, source, destination);

    // The close is one transaction, the merge: its confirmation comes before the wallet is asked,
    // and waiting on the wallet is not a page action that would run the confirming handler.
    await expect
      .poll(
        async () => {
          await confirmMergeIfShown(page);
          return wallet.signRequests.length;
        },
        { timeout: TESTNET_STEP_TIMEOUT }
      )
      .toBe(1);
    await expect(
      page.locator('[role="status"]').filter({ hasText: copy(/approve in your wallet/) })
    ).toHaveCount(1);
    await expect(page.getByRole("button", { name: copy(/Sign & execute close/i) })).toHaveCount(0);

    await page.clock.fastForward("02:01");
    await expectPlainCopy(page, copy(/Your wallet didn't respond in time/), "SUBMIT_TRANSACTION");
    await expect(page.getByText(copy(/this transaction was not signed or sent/))).toBeVisible();
    await expect(page.getByText(copy(/Close the earlier prompt in your wallet/))).toBeVisible();
    await expect(page.getByRole("button", { name: copy("Change wallet or key") })).toBeVisible();
    // The stub never answers the first prompt, so Retry is held for its 5 s, then offered.
    const retry = page.getByRole("button", { name: copy("Retry") });
    await expect(retry).toBeDisabled();
    await expect(retry).toBeEnabled({ timeout: 15_000 });
    expect(wallet.signRequests).toHaveLength(1);
  });
});

test.describe("wallet state checked before signing", () => {
  async function toWalletReady(page: Page): Promise<void> {
    await enterSourceAndAnalyze(page, source.publicKey());
    await enterDestinationAndBegin(page, destination.publicKey());
    await connectStubWallet(page);
  }

  test("an account switch after connecting is caught when the tab regains focus", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await page.clock.install();
    const other = Keypair.random();
    const wallet = await installWalletStub(page, {
      address: source.publicKey(),
      sign: { kind: "approve", keypair: source },
    });
    await toWalletReady(page);

    wallet.set({ address: other.publicKey(), sign: { kind: "approve", keypair: other } });
    // Past the 5 s between re-checks, then back to the tab.
    await page.clock.fastForward("00:06");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));

    await expect(page.getByRole("button", { name: copy("Reconnect wallet") })).toBeVisible({
      timeout: TESTNET_STEP_TIMEOUT,
    });
    await expect(page.getByText(copy(/Connected:/))).toHaveCount(0);
    await page.getByRole("checkbox").check();
    await expect(page.getByRole("button", { name: copy(/Sign & execute close/i) })).toBeDisabled();
    expect(wallet.signRequests).toHaveLength(0);
  });

  test("a wallet that signs with another account is refused with the account named", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const other = Keypair.random();
    const wallet = await installWalletStub(page, {
      address: source.publicKey(),
      sign: { kind: "approve", keypair: source },
    });
    await toWalletReady(page);
    let submits = 0;
    await page.route("**/api/v1/testnet/submit", (route) => {
      submits++;
      return route.abort("failed");
    });

    // The account switches inside the wallet, with no event the page could see.
    wallet.set({ sign: { kind: "approve", keypair: other } });
    await page.getByRole("checkbox").check();
    await page.getByRole("button", { name: copy(/Sign & execute close/i) }).click();

    const short = `${other.publicKey().slice(0, 4)}…${other.publicKey().slice(-4)}`;
    await expectPlainCopy(
      page,
      phrase(ERRORS, (e) => e.walletAccountMismatch, { reported: short, expected: ANY_VALUE }),
      "SUBMIT_TRANSACTION"
    );
    await expect(
      page.getByRole("button", { name: copy("Disconnect and choose another wallet") })
    ).toBeVisible();
    await expect(page.getByRole("list", { name: copy("Keys that can sign") })).toContainText(
      source.publicKey().slice(-4)
    );
    expect(wallet.signRequests).toHaveLength(1);
    expect(submits).toBe(0);
  });

  test("a wallet on another network is blocked before any prompt", async ({ page }) => {
    test.setTimeout(180_000);
    const wallet = await installWalletStub(page, {
      address: source.publicKey(),
      network: "PUBLIC",
      sign: { kind: "approve", keypair: source },
    });
    await toWalletReady(page);

    await expect(
      page.getByText(copy(/Your wallet is on a different network than this page/))
    ).toBeVisible();
    await page.getByRole("checkbox").check();
    const sign = page.getByRole("button", { name: copy(/Sign & execute close/i) });
    await expect(sign).toBeDisabled();
    await sign.click({ force: true });
    expect(wallet.signRequests).toHaveLength(0);
  });
});

test.describe("a close stopped part way", () => {
  test("a failure after a confirmed round states what is done and claims nothing false", async ({
    page,
  }) => {
    test.setTimeout(300_000);
    // A claimable balance of a throwaway asset forces a claim round before the merge round. The
    // claim round is really confirmed; the merge round's build is then refused at the proxy.
    const owner = Keypair.random();
    const issuer = Keypair.random();
    const receiver = Keypair.random();
    await Promise.all([fund(owner.publicKey()), fund(issuer.publicKey())]);
    await fund(receiver.publicKey());
    const asset = new Asset("PART", issuer.publicKey());
    await submitOps(issuer, [
      Operation.createClaimableBalance({
        asset,
        amount: "5",
        claimants: [new Claimant(owner.publicKey())],
      }),
    ]);

    await enterSourceAndAnalyze(page, owner.publicKey());
    // Each group opens on its own when it holds a decision that was not there before.
    await page
      .getByRole("radio", { name: phrase(DECISIONS, (d) => d.claim.addTrustline, "PART") })
      .check();
    // The claim answer re-plans, and only the new plan asks what happens to the claimed PART.
    const giveBack = page.getByRole("radio", {
      name: phrase(DECISIONS, (d) => d.asset.issuer, {
        code: "PART",
        balance: ANY_VALUE,
        fromExit: false,
      }),
    });
    await giveBack.check({ timeout: TESTNET_STEP_TIMEOUT });
    await enterDestinationAndBegin(page, receiver.publicKey());
    await expectSigningPanel(page);
    await enterSecretKey(page, owner.secret());
    await page.getByRole("checkbox").check();

    let builds = 0;
    const raw = "upstream request timed out after 30000ms";
    await page.route("**/api/v1/testnet/close/transactions", (route) =>
      ++builds === 1 ? route.continue() : failWith(503, raw)(route)
    );
    await page.getByRole("button", { name: copy(/Sign & execute close/i) }).click();

    await expectPlainCopy(
      page,
      phrase(ERRORS, (e) => e.confirmedSoFar, {
        confirmed: ANY_VALUE as unknown as number,
        total: ANY_VALUE as unknown as number,
        closed: false,
      }),
      raw
    );
    await expect(page.getByText(copy(/No new transaction was sent/))).toBeVisible();
    await expectNoFalseClaim(page);
    expect(builds).toBe(2);
  });
});
