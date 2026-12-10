import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Keypair } from "@stellar/stellar-sdk";
import * as navigation from "next/navigation";
import AssetDispositionCard from "@/components/plan/AssetDispositionCard";
import PlanView from "@/components/plan/PlanView";
import { activeRegistry } from "@/lib/exchange-registry";
import type { AssetConvertibility } from "@/lib/api/plan-adapters";
import { assetResolved } from "@/lib/plan/asset-resolution";
import { defaultRefusals, defaultTransferAssets } from "@/lib/plan/default-transfer";
import { DECISIONS_VERSION, type DecisionSnapshot } from "@/lib/session/decision-snapshot";
import { restoreAssetDecisions, snapshotOf } from "@/lib/session/restore-decisions";
import { useDemolishStore } from "@/store/demolish";
import type { AccountState } from "@/types/account";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";

const SOURCE = Keypair.random().publicKey();
const WALLET = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();
const EXCHANGE = activeRegistry().entries.find((e) => !e.network)!.address;
const ISSUER = Keypair.random().publicKey();

const noRoute = (code: string): AssetConvertibility => ({
  asset: `${code}:${ISSUER}`,
  code,
  issuer: ISSUER,
  balance: "5",
  convertible: false,
});
const NORT = noRoute("NORT");
const AQUA = noRoute("AQUA");
const SWAPPABLE: AssetConvertibility = {
  ...noRoute("USDC"),
  convertible: true,
  quote: { estimatedReceive: "20000000", minAmountOut: "19000000" },
};
const TOKEN: AssetConvertibility = {
  asset: "CBI7UCH5KGSVQRO5H4SUCZUTZABCITZLRHQQZTWL2TK4RZ72TAR6IHRV",
  code: "TKN",
  balance: "5",
  convertible: false,
  token: {
    contract: "CBI7UCH5KGSVQRO5H4SUCZUTZABCITZLRHQQZTWL2TK4RZ72TAR6IHRV",
    symbol: "TKN",
    decimals: 7,
    rawBalance: "50000000",
    arrivesFromExit: false,
  },
};

const base = {
  network: "testnet" as const,
  conversions: [NORT, AQUA, SWAPPABLE, TOKEN, { ...noRoute("EXIT"), arrivesFromExit: true }],
  dispositions: {},
  source: SOURCE,
  destination: WALLET,
  acknowledgedFor: WALLET,
  memo: "",
  refusedFor: {},
};

const account: AccountState = {
  address: SOURCE,
  network: "testnet",
  sequence: "1",
  nativeBalanceLumens: "10.0000000",
  dataEntries: [],
  signers: [],
  thresholds: { low: 0, med: 0, high: 0 },
  numSubEntries: 2,
  numSponsoring: 0,
  sponsoredEntries: [],
  sponsorshipEnumerationIncomplete: false,
  sponsoredBy: null,
  authImmutable: false,
  trustlines: [NORT, AQUA].map((c) => ({
    asset: c.asset,
    balance: "5.0000000",
    code: c.code,
    issuer: ISSUER,
    authorized: true,
    authorizedToMaintainLiabilities: false,
    clawbackEnabled: false,
  })) as unknown as AccountState["trustlines"],
  openOffers: [],
  poolShares: [],
  claimableBalances: [],
  subEntryMismatch: false,
  defiPositions: emptyDefiPositionsResult(SOURCE),
  defiPositionsWarnings: [],
};

const store = () => useDemolishStore.getState();

beforeEach(() => {
  store().reset();
  spyOn(navigation, "useRouter").mockImplementation(
    () => ({ push: () => {}, replace: () => {} }) as never
  );
});

afterEach(() => {
  cleanup();
  mock.restore();
});

describe("which assets default to a transfer to the merge destination", () => {
  test("a classic asset with no swap route, for a confirmed personal wallet with no memo", () => {
    expect(defaultTransferAssets(base)).toEqual([NORT.asset, AQUA.asset]);
  });

  test("none for an exchange, before a destination, unconfirmed, with a memo, or to itself", () => {
    expect(
      defaultTransferAssets({ ...base, destination: EXCHANGE, acknowledgedFor: EXCHANGE })
    ).toEqual([]);
    expect(defaultTransferAssets({ ...base, destination: "", acknowledgedFor: null })).toEqual([]);
    expect(defaultTransferAssets({ ...base, destination: "GABC" })).toEqual([]);
    expect(defaultTransferAssets({ ...base, acknowledgedFor: OTHER })).toEqual([]);
    expect(defaultTransferAssets({ ...base, memo: "4411" })).toEqual([]);
    expect(
      defaultTransferAssets({ ...base, destination: SOURCE, acknowledgedFor: SOURCE })
    ).toEqual([]);
  });

  test("never an answered asset, and not where a check refused it until asked again", () => {
    expect(defaultTransferAssets({ ...base, dispositions: { [NORT.asset]: "issuer" } })).toEqual([
      AQUA.asset,
    ]);
    expect(defaultTransferAssets({ ...base, refusedFor: { [NORT.asset]: WALLET } })).toEqual([
      AQUA.asset,
    ]);
    expect(defaultTransferAssets({ ...base, refusedFor: { [NORT.asset]: OTHER } })).toEqual([
      NORT.asset,
      AQUA.asset,
    ]);
  });

  test("the plan's refusals count only for an asked asset at that exact destination", () => {
    const blockers = [
      { code: "destination_lacks_trustline", asset: NORT.asset, destination: WALLET },
      { code: "destination_lacks_trustline", asset: AQUA.asset, destination: OTHER },
      { code: "destination_not_authorized", asset: SWAPPABLE.asset, destination: WALLET },
      { code: "plan_blocker" },
    ];
    expect(defaultRefusals(blockers, WALLET, [NORT.asset, AQUA.asset])).toEqual({
      [NORT.asset]: "destination_lacks_trustline",
    });
  });
});

describe("the store keeps defaults apart from the user's answers", () => {
  const answers = () => ({
    network: "testnet" as const,
    dispositions: store().assetDispositions,
    transferDestinations: store().transferDestinations,
    transferDefaults: store().transferDefaults,
  });

  test("a default is set pending, is an answer only once its check passes, and follows the destination", () => {
    store().reconcileDefaultTransfers(WALLET, [NORT.asset]);
    expect(store().assetDispositions[NORT.asset]).toBe("transfer");
    expect(store().transferDestinations[NORT.asset]).toBe(WALLET);
    expect(assetResolved(NORT, answers())).toBe(false);

    store().settleDefaultChecks(WALLET, [NORT.asset], {});
    expect(assetResolved(NORT, answers())).toBe(true);

    store().reconcileDefaultTransfers(OTHER, [NORT.asset]);
    expect(store().transferDestinations[NORT.asset]).toBe(OTHER);
    expect(store().transferDefaults[NORT.asset]).toEqual({ destination: OTHER, check: "pending" });
    expect(assetResolved(NORT, answers())).toBe(false);

    store().reconcileDefaultTransfers(null, []);
    expect(store().assetDispositions[NORT.asset]).toBeUndefined();
    expect(store().transferDestinations[NORT.asset]).toBeUndefined();
  });

  test("an answer the user gives is never touched by a destination change", () => {
    store().reconcileDefaultTransfers(WALLET, [NORT.asset, AQUA.asset]);
    store().setAssetDisposition(NORT.asset, "issuer");
    store().setTransferDestination(AQUA.asset, WALLET);
    store().reconcileDefaultTransfers(OTHER, []);
    store().reconcileDefaultTransfers(null, []);
    expect(store().assetDispositions).toEqual({ [NORT.asset]: "issuer", [AQUA.asset]: "transfer" });
    expect(store().transferDestinations).toEqual({ [AQUA.asset]: WALLET });
    expect(store().transferDefaults).toEqual({});
  });

  test("a refusal returns the asset to needing an answer, and a stale answer is ignored", () => {
    store().reconcileDefaultTransfers(WALLET, [NORT.asset, AQUA.asset]);
    store().settleDefaultChecks(OTHER, [], { [NORT.asset]: "destination_lacks_trustline" });
    expect(store().assetDispositions[NORT.asset]).toBe("transfer");

    store().settleDefaultChecks(WALLET, [AQUA.asset], {
      [NORT.asset]: "destination_lacks_trustline",
    });
    expect(store().assetDispositions[NORT.asset]).toBeUndefined();
    expect(store().refusedDefaults[NORT.asset]).toEqual({
      destination: WALLET,
      code: "destination_lacks_trustline",
    });
    expect(store().transferDefaults[AQUA.asset]?.check).toBe("ok");

    store().settleDefaultChecks(WALLET, [], { [AQUA.asset]: null });
    expect(store().refusedDefaults[AQUA.asset]).toEqual({ destination: WALLET, code: null });
    store().checkDefaultAgain(AQUA.asset);
    expect(store().refusedDefaults[AQUA.asset]).toBeUndefined();
  });
});

describe("restored answers always win over the default", () => {
  const snapshot = (): DecisionSnapshot => ({
    v: DECISIONS_VERSION,
    network: "testnet",
    source: SOURCE,
    destination: WALLET,
    memo: null,
    memoType: null,
    destinationAcknowledgedFor: WALLET,
    assetDispositions: { [NORT.asset]: "issuer" },
    transferDestinations: {},
    claimableBalanceSelections: {},
    seen: { [NORT.asset]: "line:5.0000000" },
  });

  test("restored after the default, the restored answer replaces it and is no longer a default", () => {
    store().reconcileDefaultTransfers(WALLET, [NORT.asset]);
    expect(restoreAssetDecisions(snapshot(), account)).toEqual([]);
    expect(store().assetDispositions[NORT.asset]).toBe("issuer");
    expect(store().transferDefaults).toEqual({});
    store().reconcileDefaultTransfers(OTHER, []);
    expect(store().assetDispositions[NORT.asset]).toBe("issuer");
  });

  test("restored before the default, the asset is never eligible for it", () => {
    restoreAssetDecisions(snapshot(), account);
    expect(
      defaultTransferAssets({ ...base, dispositions: store().assetDispositions })
    ).not.toContain(NORT.asset);
  });

  test("an unreviewed default is not kept as an answer across a reload", () => {
    store().setAccountState(account);
    store().reconcileDefaultTransfers(WALLET, [NORT.asset]);
    store().setAssetDisposition(AQUA.asset, "issuer");
    const kept = snapshotOf("testnet", SOURCE, store(), null);
    expect(kept.assetDispositions).toEqual({ [AQUA.asset]: "issuer" });
    expect(kept.transferDestinations).toEqual({});
  });
});

function card(props: Partial<Parameters<typeof AssetDispositionCard>[0]> = {}) {
  return render(
    <AssetDispositionCard
      network="testnet"
      item={NORT}
      disposition={undefined}
      transferDestination={undefined}
      mergeDestination={WALLET}
      onSetDisposition={() => {}}
      onSetTransferDestination={() => {}}
      {...props}
    />
  );
}

describe("each card opens with the outcome, and a refused default says why", () => {
  test("a convertible and a no-route card each lead with their outcome and their own heading", () => {
    card({ item: SWAPPABLE, disposition: "convert" });
    expect(screen.getByTestId("asset-card-outcome").textContent).toBe(
      "Converts to about 2 XLM through the DEX."
    );
    expect(screen.queryByTestId("no-route-heading")).toBeNull();
    cleanup();
    card();
    expect(screen.getByTestId("asset-card-outcome").textContent).toBe(
      "Can't be converted: no buyers on the DEX. Choose what to do with it."
    );
    const heading = screen.getByTestId("no-route-heading");
    expect(heading.textContent).toContain("no swap route on the DEX");
    expect(heading.querySelector("svg")?.getAttribute("class")).toContain("lucide-ban");
  });

  test("a status is plain text, not a button-like badge", () => {
    card({ item: SWAPPABLE, disposition: "convert" });
    const status = screen.getByTestId("asset-status");
    expect(status.tagName).toBe("SPAN");
    expect(status.className).not.toMatch(/\b(?:border|rounded|uppercase|bg-)/);
  });

  test("a default being checked, and one that passed, say where the balance goes", () => {
    const pending = { destination: WALLET, check: "pending" as const };
    card({ disposition: "transfer", transferDestination: WALLET, defaultTransfer: pending });
    expect(screen.getByTestId("asset-card-outcome").textContent).toContain("Checking that");
    cleanup();
    card({
      disposition: "transfer",
      transferDestination: WALLET,
      defaultTransfer: { destination: WALLET, check: "ok" },
    });
    expect(screen.getByTestId("asset-card-outcome").textContent).toBe(
      "Goes to the account you are merging into, as NORT."
    );
    expect(screen.queryByTestId("default-refused")).toBeNull();
  });

  for (const [code, says] of [
    ["destination_lacks_trustline", "has no NORT trustline"],
    ["destination_not_authorized", "not authorized by the issuer"],
    ["destination_limit_too_low", "has no room for this balance"],
    ["transfer_destination_missing", "does not exist on the network yet"],
    ["destination_requires_memo", "needs a memo on every payment"],
    ["something_new", "cannot receive NORT"],
    [null, "could not check"],
  ] as const) {
    test(`a refusal (${code}) is worded by its code, with the ways out and a check again`, async () => {
      const again = mock((_asset: string) => {});
      card({ refusedDefault: { destination: WALLET, code }, onCheckAgain: again });
      const notice = screen.getByTestId("default-refused");
      expect(notice.textContent).toContain(says);
      expect(notice.textContent).toContain("return the balance to the issuer");
      await act(async () => {
        fireEvent.click(within(notice).getByRole("button", { name: /Check again/ }));
      });
      expect(again).toHaveBeenCalledWith(NORT.asset);
    });
  }

  test("a refusal for another destination is not shown", () => {
    card({ refusedDefault: { destination: OTHER, code: "destination_lacks_trustline" } });
    expect(screen.queryByTestId("default-refused")).toBeNull();
  });
});

describe("the plan page checks the defaults against the destination", () => {
  function planAnswer(blockers: unknown[]): Response {
    return new Response(JSON.stringify({ blockers, steps: [], decisionPoints: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  async function enterWallet(): Promise<void> {
    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText("G... (where to send your XLM)"), {
        target: { value: WALLET },
      });
    });
    await act(async () => {
      fireEvent.click(
        screen.getByLabelText(
          "This address is a personal wallet, not an exchange or custodial account."
        )
      );
    });
  }

  test("a destination without one asset's trustline takes back only that default, with the ways out", async () => {
    const asked: unknown[] = [];
    spyOn(globalThis, "fetch").mockImplementation((async (url: string, init?: RequestInit) => {
      if (String(url).includes("/close/plan")) {
        asked.push(JSON.parse(String(init?.body)));
        return planAnswer([
          {
            code: "destination_lacks_trustline",
            message: "raw API wording",
            asset: AQUA.asset,
            destination: WALLET,
          },
        ]);
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch);
    await act(async () => {
      render(
        <PlanView
          account={account}
          conversions={[NORT, AQUA]}
          claimableBalanceDecisions={[]}
          blockers={[]}
          planFeeStroops={null}
          network="testnet"
          onRefresh={() => {}}
          loading={false}
        />
      );
    });
    await enterWallet();
    await waitFor(() => expect(screen.queryByTestId("default-refused")).not.toBeNull(), {
      timeout: 3000,
    });
    expect(asked).toHaveLength(1);
    expect(store().transferDefaults[NORT.asset]?.check).toBe("ok");
    expect(store().assetDispositions[AQUA.asset]).toBeUndefined();
    const notice = screen.getByTestId("default-refused");
    expect(notice.textContent).toContain("has no AQUA trustline");
    expect(notice.textContent).not.toContain("raw API wording");
    expect(screen.getAllByTestId("asset-card-outcome").map((p) => p.textContent)).toContain(
      "Goes to the account you are merging into, as NORT."
    );
  });

  test("a check that fails takes the defaults back rather than counting them as answered", async () => {
    spyOn(globalThis, "fetch").mockImplementation(
      (async () =>
        new Response(JSON.stringify({ code: "plan_superseded" }), {
          status: 429,
        })) as unknown as typeof fetch
    );
    await act(async () => {
      render(
        <PlanView
          account={account}
          conversions={[NORT]}
          claimableBalanceDecisions={[]}
          blockers={[]}
          planFeeStroops={null}
          network="testnet"
          onRefresh={() => {}}
          loading={false}
        />
      );
    });
    await enterWallet();
    await waitFor(() => expect(store().refusedDefaults[NORT.asset]).toBeDefined(), {
      timeout: 3000,
    });
    expect(store().assetDispositions[NORT.asset]).toBeUndefined();
    expect(screen.getByTestId("default-refused").textContent).toContain("could not check");
  });

  test("a default the final plan refuses on proceed goes back to needing an answer", async () => {
    let plans = 0;
    spyOn(globalThis, "fetch").mockImplementation((async (url: string) => {
      if (String(url).includes("/mediator/check/")) {
        return new Response(JSON.stringify({ requiresMediator: false, available: true }), {
          status: 200,
        });
      }
      if (String(url).includes("/close/plan")) {
        plans++;
        return planAnswer(
          plans === 1
            ? []
            : [
                {
                  code: "destination_not_authorized",
                  message: "raw",
                  asset: NORT.asset,
                  destination: WALLET,
                },
              ]
        );
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch);
    await act(async () => {
      render(
        <PlanView
          account={account}
          conversions={[NORT]}
          claimableBalanceDecisions={[]}
          blockers={[]}
          planFeeStroops={null}
          network="testnet"
          onRefresh={() => {}}
          loading={false}
        />
      );
    });
    await enterWallet();
    await waitFor(() => expect(store().transferDefaults[NORT.asset]?.check).toBe("ok"), {
      timeout: 3000,
    });
    const proceed = screen.getByRole("button", { name: /^Review the full plan/ });
    await waitFor(() => expect((proceed as HTMLButtonElement).disabled).toBe(false));
    await act(async () => {
      fireEvent.click(proceed);
    });
    await waitFor(() => expect(store().refusedDefaults[NORT.asset]).toBeDefined());
    expect(store().assetDispositions[NORT.asset]).toBeUndefined();
    expect(screen.getByTestId("default-refused").textContent).toContain(
      "not authorized by the issuer"
    );
  });
});
