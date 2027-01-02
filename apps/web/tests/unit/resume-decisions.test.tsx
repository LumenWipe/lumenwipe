import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Keypair } from "@stellar/stellar-sdk";
import * as navigation from "next/navigation";
import AnalyzePage from "@/app/(app)/[network]/analyze/page";
import AccountEntryForm from "@/components/account-entry/AccountEntryForm";
import * as walletConnection from "@/hooks/useWalletKitConnection";
import { closeOwner, saveCloseSession } from "@/lib/session/close-record";
import { savedDecisionsOf, sameHolding } from "@/lib/session/restore-decisions";
import { findResumableFor, resumeSavedClose } from "@/lib/session/resume";
import {
  listSessions,
  loadSession,
  recordConfirmed,
  confirmationOf,
  saveSession,
  saveUnconfirmed,
} from "@/lib/session/store";
import {
  CLOSE_CHOICES_RESTORED,
  CONFIRMATIONS_ASKED_AGAIN,
  REVIEW_RESTORED,
} from "@/lib/utils/user-error";
import { useDemolishStore } from "@/store/demolish";
import { useNetworkStore } from "@/store/network";
import type { AccountState, Trustline } from "@/types/account";
import { RECORD_VERSION, type SavedDecisions, type SessionRecord } from "@/types/session";
import { freshAccount } from "./fixtures/account";
import { fakeFetch } from "./fixtures/fetch";
import { installIndexedDb, removeIndexedDb } from "./fixtures/indexed-db";
import { fakeRouter } from "./fixtures/navigation";
import { en } from "./fixtures/notice";

const SOURCE = Keypair.random().publicKey();
const DEST = Keypair.random().publicKey();
const PAYEE = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();
const RETURNED = `LWR:${ISSUER}`;
const MOVED = `USDC:${ISSUER}`;
const BALANCE = "00000000" + "c".repeat(56);
const params = Object.assign(Promise.resolve({ network: "testnet" as const }), {
  status: "fulfilled",
  value: { network: "testnet" as const },
});

function trustline(asset: string, balance: string): Trustline {
  const [code = "", issuer = ""] = asset.split(":");
  return {
    asset,
    code,
    issuer,
    balance,
    limit: "1000",
    authorized: true,
    authorization: "authorized",
    clawbackEnabled: false,
  };
}

/** The account as the first round left it: the claim landed in a new trustline. */
function afterClaim(returned = "5.0000000"): AccountState {
  return freshAccount(SOURCE, {
    trustlines: [trustline(RETURNED, returned), trustline(MOVED, "2.0000000")],
    numSubEntries: 2,
  });
}

/** The answers given before the first round: return the claimed asset, send the other one on. */
const DECIDED: SavedDecisions = {
  assetDispositions: { [RETURNED]: "issuer", [MOVED]: "transfer" },
  transferDestinations: { [MOVED]: PAYEE },
  claimableBalanceSelections: { [BALANCE]: "add_trustline_then_claim" },
  seen: { [RETURNED]: `claim:${BALANCE}=5.0000000`, [MOVED]: "line:2.0000000" },
};

function record(over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    version: RECORD_VERSION,
    id: "saved",
    network: "testnet",
    sourceAddress: SOURCE,
    destinationAddress: DEST,
    memo: null,
    memoType: null,
    mediatorRequired: false,
    completedSteps: [
      {
        index: 0,
        type: "CLAIM_BALANCES",
        txHash: "a".repeat(64),
        confirmedAt: new Date().toISOString(),
      },
    ],
    currentStepIndex: 1,
    stepCount: 4,
    stepBase: 0,
    status: "in_progress",
    decisions: DECIDED,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...over,
  };
}

let push: ReturnType<typeof mock>;
let account: () => AccountState;

function stubFetch(): void {
  spyOn(globalThis, "fetch").mockImplementation(
    fakeFetch((url) => {
      if (url.includes("/account/")) return Response.json(account());
      if (url.includes("/close/plan")) {
        return Response.json({ status: "ready", blockers: [], steps: [], decisionPoints: [] });
      }
      return Response.json({});
    })
  );
}

async function analyzed(): Promise<void> {
  await act(async () => {
    render(<AnalyzePage params={params} />);
  });
  await screen.findByText("Account analyzed", undefined, { timeout: 3000 });
}

beforeEach(() => {
  installIndexedDb();
  window.sessionStorage.clear();
  useDemolishStore.getState().reset();
  useNetworkStore.setState({ network: "testnet" });
  account = () => afterClaim();
  push = mock(() => {});
  const router = fakeRouter({ push });
  spyOn(navigation, "useRouter").mockImplementation(() => router);
  spyOn(navigation, "useSearchParams").mockImplementation(
    () => new URLSearchParams(`source=${SOURCE}`) as never
  );
  stubFetch();
});

afterEach(() => {
  cleanup();
  mock.restore();
  removeIndexedDb();
});

describe("the review confirm keeps the answers in the saved close", () => {
  function decide(): void {
    const store = useDemolishStore.getState();
    store.setAddresses(SOURCE, DEST);
    store.setAccountState(afterClaim());
    store.setAssetDisposition(RETURNED, "issuer");
    store.setAssetDisposition(MOVED, "transfer");
    store.setTransferDestination(MOVED, PAYEE);
    store.acknowledgeDestination(DEST);
    store.acknowledgeDefiPositions(SOURCE);
    store.acknowledgeIssuerSupply(SOURCE);
    store.setPositionLeftBehind(`defi_leave:${SOURCE}:C1`, true);
    store.acknowledgeConversionImpact("CTOKEN", "100");
    store.initSession();
  }

  test("only the four answer maps are written, each bound to what the account held", async () => {
    decide();
    const id = await saveCloseSession(closeOwner("testnet", SOURCE));
    const saved = await loadSession(id!);
    expect(saved?.decisions).toEqual({
      assetDispositions: { [RETURNED]: "issuer", [MOVED]: "transfer" },
      transferDestinations: { [MOVED]: PAYEE },
      claimableBalanceSelections: {},
      seen: { [RETURNED]: "line:5.0000000", [MOVED]: "line:2.0000000" },
    });
    expect(Object.keys(saved!.decisions!).sort()).toEqual([
      "assetDispositions",
      "claimableBalanceSelections",
      "seen",
      "transferDestinations",
    ]);
    // No consent, no key, no transaction, no plan and no plan hash anywhere in the record.
    const raw = JSON.stringify((await listSessions())[0]);
    for (const absent of [
      "Acknowledged",
      "positionsLeftBehind",
      "defi_leave",
      "CTOKEN",
      "secret",
      "Xdr",
      "executionPlan",
      "planHash",
      "planSignature",
    ]) {
      expect(raw).not.toContain(absent);
    }
  });

  test("a transfer destination that is not an account address is never written", () => {
    decide();
    useDemolishStore.getState().setTransferDestination(MOVED, "GNOTANADDRESS");
    const kept = savedDecisionsOf("testnet", SOURCE, useDemolishStore.getState());
    expect(kept.transferDestinations).toEqual({});
  });

  test("a confirm again replaces the answers and keeps the progress", async () => {
    await saveSession(record());
    await recordConfirmed("saved", confirmationOf(["REMOVE_TRUSTLINES"], "b".repeat(64), 2));
    await saveUnconfirmed("saved", { hash: "h", covers: ["MERGE"], validUntil: 5 } as never);
    const before = await loadSession("saved");

    const changed: SavedDecisions = { ...DECIDED, assetDispositions: { [RETURNED]: "issuer" } };
    await saveSession(
      record({ completedSteps: [], currentStepIndex: 0, stepCount: 2, decisions: changed })
    );
    const after = await loadSession("saved");
    expect(after?.decisions).toEqual(changed);
    expect(after?.completedSteps).toEqual(before!.completedSteps);
    expect(after?.currentStepIndex).toBe(before!.currentStepIndex);
    expect(after?.createdAt).toBe(before!.createdAt);
    expect(after?.status).toBe("in_progress");
    expect(after?.unconfirmed?.hash).toBe("h");
  });
});

describe("a saved close reads back only answers it can trust", () => {
  test("a record from before the answers were kept reads with none", async () => {
    const { decisions: _none, ...old } = record();
    await saveSession(old as SessionRecord);
    expect((await loadSession("saved"))?.decisions).toBeUndefined();
  });

  test("a malformed answer drops them all, and the rest of the record reads", async () => {
    await saveSession(
      record({ decisions: { ...DECIDED, transferDestinations: { [MOVED]: "not-an-address" } } })
    );
    const saved = await loadSession("saved");
    expect(saved?.decisions).toBeUndefined();
    expect(saved?.currentStepIndex).toBe(1);

    await saveSession(record({ id: "odd", decisions: { seen: 5 } as never }));
    expect((await loadSession("odd"))?.decisions).toBeUndefined();
  });
});

describe("a resumed close in a new tab", () => {
  test("offers its answers again, and asks again for every confirmation", async () => {
    await saveSession(record());
    resumeSavedClose((await loadSession("saved"))!, "testnet");
    await analyzed();
    const state = useDemolishStore.getState();
    expect(state.assetDispositions).toEqual({ [RETURNED]: "issuer", [MOVED]: "transfer" });
    expect(state.transferDestinations).toEqual({ [MOVED]: PAYEE });
    // The claim ran in the first round: its balance is gone, and so is its answer.
    expect(state.claimableBalanceSelections).toEqual({});
    expect(state.destinationAddress).toBe(DEST);
    expect(state.destinationAcknowledgedFor).toBeNull();
    expect(state.defiPositionsAcknowledgedFor).toBeNull();
    expect(state.issuerSupplyAcknowledgedFor).toBeNull();
    expect(screen.getByText(en(CLOSE_CHOICES_RESTORED))).toBeTruthy();
    expect(screen.queryByText(en(CONFIRMATIONS_ASKED_AGAIN))).toBeNull();
  });

  test("this tab's own answers win over the record's", async () => {
    await saveSession(record());
    resumeSavedClose((await loadSession("saved"))!, "testnet");
    window.sessionStorage.setItem(
      `lumenwipe:decisions:testnet:${SOURCE}`,
      JSON.stringify({
        v: 1,
        network: "testnet",
        source: SOURCE,
        destination: DEST,
        memo: null,
        memoType: null,
        destinationAcknowledgedFor: null,
        assetDispositions: { [RETURNED]: "transfer", [MOVED]: "issuer" },
        transferDestinations: { [RETURNED]: PAYEE },
        claimableBalanceSelections: {},
        seen: { [RETURNED]: "line:5.0000000", [MOVED]: "line:2.0000000" },
      })
    );
    await analyzed();
    expect(useDemolishStore.getState().assetDispositions).toEqual({
      [RETURNED]: "transfer",
      [MOVED]: "issuer",
    });
  });

  test("an asset whose balance changed is asked again, and one that is gone is dropped", async () => {
    account = () =>
      freshAccount(SOURCE, { trustlines: [trustline(MOVED, "3.0000000")], numSubEntries: 1 });
    await saveSession(record());
    resumeSavedClose((await loadSession("saved"))!, "testnet");
    await analyzed();
    expect(useDemolishStore.getState().assetDispositions).toEqual({});
    expect(useDemolishStore.getState().transferDestinations).toEqual({});
    expect(screen.getByText(/These assets changed since you chose/).textContent).toContain("USDC");
  });

  test("a claimed balance that is not exactly what the claim carried is asked again", async () => {
    account = () => afterClaim("5.0000001");
    await saveSession(record());
    resumeSavedClose((await loadSession("saved"))!, "testnet");
    await analyzed();
    expect(useDemolishStore.getState().assetDispositions[RETURNED]).toBeUndefined();
    expect(useDemolishStore.getState().assetDispositions[MOVED]).toBe("transfer");
  });
});

describe("a claimed holding is the same holding when the line holds exactly what was claimed", () => {
  const seen = `claim:${BALANCE}=2.5000000,${"d".repeat(64)}=2.5000000`;
  test.each([
    ["line:5.0000000", true],
    ["line:5", true],
    ["line:5.0000001", false],
    ["line:4.9999999", false],
    ["line:0.0000000", false],
    ["token:5.0000000", false],
  ])("%s", (now, same) => {
    expect(sameHolding(seen, now)).toBe(same);
  });

  test("anything else must be identical", () => {
    expect(sameHolding("line:5.0000000", "line:5.0000000")).toBe(true);
    expect(sameHolding("line:5.0000000", "line:5.0000001")).toBe(false);
    expect(sameHolding(undefined, "line:5.0000000")).toBe(false);
    expect(sameHolding(`claim:${BALANCE}=x`, "line:5.0000000")).toBe(false);
  });
});

describe("analyzing an account whose close is saved continues it", () => {
  test("the entry form resumes the saved close, and its confirm keeps one record", async () => {
    await saveSession(record());
    spyOn(walletConnection, "useWalletKitConnection").mockImplementation(
      () => ({ address: SOURCE, status: "connected", network: "yes", verified: true }) as never
    );
    render(<AccountEntryForm />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "See what's in my account" }));
    });
    await waitFor(() => expect(push).toHaveBeenCalledWith(`/testnet/analyze?source=${SOURCE}`));
    const state = useDemolishStore.getState();
    expect(state.sessionId).toBe("saved");
    expect(state.resumedClose?.decisions).toEqual(DECIDED);
    expect(state.phase).toBe("IDLE");

    useDemolishStore.getState().setAccountState(afterClaim());
    expect(await saveCloseSession(closeOwner("testnet", SOURCE))).toBe("saved");
    expect((await listSessions()).map((s) => s.id)).toEqual(["saved"]);
  });

  test("the analyze page opened by its address adopts the saved close", async () => {
    await saveSession(record());
    await analyzed();
    const state = useDemolishStore.getState();
    expect(state.sessionId).toBe("saved");
    expect(state.resumedClose?.source).toBe(SOURCE);
    expect(state.assetDispositions[RETURNED]).toBe("issuer");
    expect(screen.getByText(/Continuing a close you started on/)).toBeTruthy();
  });

  test("a reload keeps the destination and memo this tab was given after the confirm", async () => {
    const typed = Keypair.random().publicKey();
    await saveSession(record({ memo: "1", memoType: "id" }));
    window.sessionStorage.setItem(
      `lumenwipe:decisions:testnet:${SOURCE}`,
      JSON.stringify({
        v: 1,
        network: "testnet",
        source: SOURCE,
        destination: typed,
        memo: "hello",
        memoType: "text",
        destinationAcknowledgedFor: null,
        assetDispositions: {},
        transferDestinations: {},
        claimableBalanceSelections: {},
        seen: {},
      })
    );
    await analyzed();
    const state = useDemolishStore.getState();
    expect(state.sessionId).toBe("saved");
    expect(state.destinationAddress).toBe(typed);
    expect(state.memo).toBe("hello");
    expect(state.memoType).toBe("text");
    expect(state.destinationAcknowledgedFor).toBeNull();
  });

  test("the restored-answers notice is said beside an earlier one, not dropped", async () => {
    await saveSession(record());
    resumeSavedClose((await loadSession("saved"))!, "testnet");
    useDemolishStore.getState().setReloadNotice(REVIEW_RESTORED);
    await analyzed();
    const both = screen.getByText(new RegExp(en(CLOSE_CHOICES_RESTORED).slice(0, 40)));
    expect(both.textContent).toContain(en(REVIEW_RESTORED));
    expect(both.textContent).toContain(en(CLOSE_CHOICES_RESTORED));
  });

  test("a saved close waiting on an unknown outcome is never adopted", async () => {
    await saveSession(record());
    await saveUnconfirmed("saved", { hash: "h", covers: ["MERGE"], validUntil: 5 } as never);
    expect(await findResumableFor("testnet", SOURCE)).toBeNull();
    await analyzed();
    expect(useDemolishStore.getState().sessionId).toBeNull();
    expect(useDemolishStore.getState().resumedClose).toBeNull();
  });

  test("a store that already holds a close of its own keeps it", async () => {
    await saveSession(record());
    useDemolishStore.getState().setAddresses(SOURCE, DEST);
    useDemolishStore.getState().initSession();
    const own = useDemolishStore.getState().sessionId;
    await analyzed();
    expect(useDemolishStore.getState().sessionId).toBe(own);
    expect(useDemolishStore.getState().resumedClose).toBeNull();
  });
});
