import { afterEach, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import AccountSummaryCard from "@/components/plan/AccountSummaryCard";
import { reserveNote } from "@/components/plan/ExpectedReceiveBreakdown";
import { expectedReceive, type ExpectedReceive } from "@/lib/plan/expected-receive";
import type { AccountState } from "@/types/account";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import { expectSameElement } from "./fixtures/focus";

const ADDRESS = "GSOURCE0000000000000000000000000000000000000000000000000";

function baseAccount(over: Partial<AccountState> = {}): AccountState {
  return {
    address: ADDRESS,
    network: "testnet",
    sequence: "1",
    nativeBalanceLumens: "10.0000000",
    dataEntries: [],
    signers: [],
    thresholds: { low: 0, med: 0, high: 0 },
    numSubEntries: 0,
    numSponsoring: 0,
    sponsoredEntries: [],
    sponsorshipEnumerationIncomplete: false,
    sponsoredBy: null,
    authImmutable: false,
    trustlines: [],
    openOffers: [],
    poolShares: [],
    claimableBalances: [],
    subEntryMismatch: false,
    defiPositions: emptyDefiPositionsResult(ADDRESS),
    defiPositionsWarnings: [],
    ...over,
  };
}

afterEach(cleanup);

const DESTINATION = "GDEST0000000000000000000000000000000000000000000000000ZZ";

function expectedFor(account: AccountState, over: Partial<ExpectedReceive> = {}): ExpectedReceive {
  return {
    ...expectedReceive({
      account,
      planFeeStroops: "100",
      relayForwardUncounted: false,
      conversions: [],
      dispositions: {},
      claims: [],
      claimSelections: {},
    }),
    ...over,
  };
}

function renderCard(
  account: AccountState,
  expected: ExpectedReceive | null = expectedFor(account),
  destination: string | null = null
) {
  return render(
    <AccountSummaryCard account={account} destinationAddress={destination} expected={expected} />
  );
}

test("the summary leads with what the close is expected to deliver, as an estimate", () => {
  const account = baseAccount();
  renderCard(account, expectedFor(account), DESTINATION);
  const lead = screen.getByTestId("expected-receive");
  const body = lead.parentElement!.children;
  expectSameElement(body[1], lead);
  expect(lead.textContent).toContain(`You will receive about 9.99999 XLM at ${DESTINATION}`);
  expect(screen.getByRole("button", { name: "Copy destination address" })).toBeTruthy();
  expect(lead.textContent).toContain("An estimate, after network fees.");
  expect(lead.textContent).not.toMatch(/guarantee|exactly/i);
  expect(screen.getByText("- 0.00001 XLM")).toBeTruthy();
  expect(screen.getByText("of which Stellar holds back until the close")).toBeTruthy();
  expect(screen.getByText("1 XLM")).toBeTruthy();
});

test("under the figure, it says how much of it Stellar was holding back", () => {
  const account = baseAccount();
  renderCard(account);
  expect(screen.getByTestId("reserve-note").textContent).toBe(
    "Includes 1 XLM that Stellar holds back in this account until it is closed."
  );
});

test("no reserve line when nothing was held back, or nothing of the account's own arrives", () => {
  const account = baseAccount();
  renderCard(account, expectedFor(account, { reserveStroops: "0" }));
  expect(screen.queryByTestId("reserve-note")).toBeNull();
  cleanup();
  renderCard(account, expectedFor(account, { balanceStroops: "100", feeStroops: "100" }));
  expect(screen.queryByTestId("reserve-note")).toBeNull();
});

test("an account at its minimum names the reserve that is left after fees, whatever a swap adds", () => {
  const account = baseAccount();
  renderCard(
    account,
    expectedFor(account, {
      balanceStroops: "15000000",
      reserveStroops: "15000000",
      feeStroops: "5000",
      swapStroops: "100000000",
      totalStroops: "114995000",
    })
  );
  expect(screen.getByTestId("reserve-note").textContent).toBe(
    "Includes 1.4995 XLM that Stellar holds back in this account until it is closed."
  );
});

test("the reserve line reads in Spanish for any amount", () => {
  const account = baseAccount();
  expect(reserveNote(expectedFor(account), "es")).toBe(
    "Incluye 1 XLM que Stellar retiene en esta cuenta hasta que la cierras."
  );
});

test("the reserve line sits under the balance it is part of", () => {
  const account = baseAccount();
  renderCard(account);
  const terms = screen.getAllByRole("term").map((t) => t.textContent);
  expect(terms.slice(0, 3)).toEqual([
    "XLM balance",
    "of which Stellar holds back until the close",
    "Network fees",
  ]);
});

test("with a swap or a claim the note says the figure counts swap minimums", () => {
  const account = baseAccount();
  renderCard(account, expectedFor(account, { estimated: true, swapStroops: "5" }));
  expect(screen.getByText(/counts the least each chosen swap may deliver/)).toBeTruthy();
  expect(screen.getByText("+ 0.0000005 XLM")).toBeTruthy();
});

test("what the figure leaves out is said under it", () => {
  const account = baseAccount();
  renderCard(account, expectedFor(account, { leavesOutDefiExits: true, unquotedSwaps: 2 }));
  expect(screen.getByText(/leaves out 2 swaps that have no estimate/)).toBeTruthy();
  expect(screen.queryByText(/Soroban resource fee/)).toBeNull();
  expect(
    screen.getByText(/leaves out any XLM that exiting your DeFi positions pays out/)
  ).toBeTruthy();
});

test("the exits' payout is its own line, and an exit it cannot count is named", () => {
  const account = baseAccount();
  renderCard(
    account,
    expectedFor(account, {
      exitStroops: "57213000",
      leavesOutDefiExits: true,
      uncomputedExits: [
        {
          protocol: "phoenix",
          contract: "CPHOENIX000000000000000000000000000000000000000000000001",
        },
        { protocol: "blend", contract: "CBLEND00000000000000000000000000000000000000000000000002" },
      ],
    })
  );
  expect(screen.getByText("DeFi exits, at least")).toBeTruthy();
  expect(screen.getByText("+ 5.7213 XLM")).toBeTruthy();
  expect(
    screen.getByText(
      /leaves out what exiting the Phoenix position in CPHOENIX…00000001 and the Blend position in CBLEND00…00000002 pays out\./
    )
  ).toBeTruthy();
  expect(screen.queryByText(/any XLM that exiting your DeFi positions/)).toBeNull();
});

test("the pool withdrawals' XLM is its own line, shown only when there is some", () => {
  const account = baseAccount();
  renderCard(account, expectedFor(account, { poolStroops: "990000000" }));
  expect(screen.getByText("Pool withdrawals, at least")).toBeTruthy();
  expect(screen.getByText("+ 99 XLM")).toBeTruthy();
  expect(screen.getByText(/least XLM each pool withdrawal may return/)).toBeTruthy();
  expect(screen.queryByText(/least each chosen swap may deliver/)).toBeNull();
  cleanup();
  renderCard(account);
  expect(screen.queryByText("Pool withdrawals, at least")).toBeNull();
});

test("an exit that spends more than it pays in shows as a subtraction", () => {
  const account = baseAccount();
  renderCard(account, expectedFor(account, { exitStroops: "-20000000" }));
  expect(screen.getByText("- 2 XLM")).toBeTruthy();
});

test("without a plan estimate the counts still render and no figure is shown", () => {
  renderCard(baseAccount(), null);
  expect(screen.queryByTestId("expected-receive")).toBeNull();
  expect(screen.getByText("Assets added (trustlines)")).toBeTruthy();
});

test("the counts sit in two columns below 640px and cannot overflow at 320px", () => {
  renderCard(baseAccount());
  const list = screen.getByText("Assets added (trustlines)").closest("ul")!;
  expect(list.className).toMatch(/(^| )grid-cols-2( |$)/);
  expect(list.className).toContain("sm:grid-cols-3");
  for (const item of Array.from(list.children)) {
    expect(item.className).toContain("min-w-0");
  }
});

test("the card computes no amount with floats", () => {
  const source = readFileSync(
    join(import.meta.dir, "../../components/plan/AccountSummaryCard.tsx"),
    "utf8"
  );
  expect(source).not.toMatch(/parseFloat|Number\(|toFixed/);
});

test("a real OctoPos snapshot shows the octopos verification badge", () => {
  renderCard(
    baseAccount({ defiPositions: emptyDefiPositionsResult(ADDRESS, "mainnet") }) // source: "empty"
  );
  expect(screen.getByText("Verified with OctoPos")).toBeDefined();
});

test("a confirmed-empty direct read shows the lumenwipe verification badge", () => {
  renderCard(
    baseAccount({
      defiPositions: {
        ...emptyDefiPositionsResult(ADDRESS, "mainnet"),
        source: "octopos-degraded-direct-read-confirmed",
        timestamp: null,
      },
    })
  );
  expect(screen.getByText("Verified by LumenWipe")).toBeDefined();
});

test("a confirmed sweep with a real detected position also shows the lumenwipe badge", () => {
  renderCard(
    baseAccount({
      defiPositions: {
        ...emptyDefiPositionsResult(ADDRESS, "mainnet"),
        source: "octopos-degraded-direct-read-confirmed",
        timestamp: null,
        positions: [
          {
            protocol: "blend",
            positionType: "supply",
            contractAddress: "CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD",
            assetAddress: "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA",
            bTokenAmount: "99997766",
            usdValue: null,
          },
        ],
      },
    })
  );
  expect(screen.getByText("Verified by LumenWipe")).toBeDefined();
  expect(screen.getByText("1")).toBeDefined();
});

test("a totally unconfirmed degraded result shows no verification badge", () => {
  renderCard(
    baseAccount({
      defiPositions: {
        ...emptyDefiPositionsResult(ADDRESS, "mainnet"),
        source: "octopos-degraded-fallback",
        timestamp: null,
      },
    })
  );
  expect(screen.queryByText(/Verified (with|by)/)).toBeNull();
});

test("the expected amount is set in tabular numerals", () => {
  const account = baseAccount();
  renderCard(account, expectedFor(account), DESTINATION);
  const amount = screen.getByText("9.99999 XLM");
  expect(amount.classList.contains("tabular-nums")).toBe(true);
  expect(amount.classList.contains("text-value")).toBe(true);
});
