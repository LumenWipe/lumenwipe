import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Keypair } from "@stellar/stellar-sdk";
import * as navigation from "next/navigation";
import AccountEntryForm from "@/components/account-entry/AccountEntryForm";
import * as walletConnection from "@/hooks/useWalletKitConnection";
import { dropAskedAhead } from "@/lib/api/ask-ahead";
import { useDemolishStore } from "@/store/demolish";
import { useNetworkStore } from "@/store/network";
import type { SessionRecord } from "@/types/session";
import { fakeFetch } from "./fixtures/fetch";
import { fakeRouter } from "./fixtures/navigation";
import { stubSavedCloses } from "./fixtures/saved-closes";
import { sessionRecord } from "./fixtures/session";

const SOURCE = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();
const ANALYSIS = `/testnet/analyze?source=${SOURCE}`;
const now = new Date().toISOString();

let push: ReturnType<typeof mock>;
let prefetch: ReturnType<typeof mock>;
/** The accounts asked about, in order. */
let asked: string[];
let wallet: Partial<walletConnection.WalletKitConnection>;

const field = (): HTMLElement => screen.getByRole("textbox");
const button = (): HTMLElement => screen.getByRole("button", { name: "See what's in my account" });
const type = (value: string): boolean => fireEvent.change(field(), { target: { value } });
/** Long enough for the saved closes to have been read, and a request to have left. */
const settled = (): Promise<void> => act(async () => void (await Bun.sleep(5)));

beforeEach(() => {
  asked = [];
  wallet = { address: null, status: "disconnected", network: "unknown" };
  push = mock(() => {});
  prefetch = mock(() => {});
  const router = fakeRouter({ push, prefetch });
  useDemolishStore.getState().reset();
  useNetworkStore.setState({ network: "testnet" });
  stubSavedCloses();
  spyOn(navigation, "useRouter").mockImplementation(() => router);
  spyOn(walletConnection, "useWalletKitConnection").mockImplementation(
    () => ({ connect: async () => {}, disconnect: async () => {}, ...wallet }) as never
  );
  spyOn(globalThis, "fetch").mockImplementation(
    fakeFetch(async (url) => {
      const account = /\/api\/testnet\/account\/(G\w+)$/.exec(url)?.[1];
      if (account) asked.push(account);
      return Response.json({});
    })
  );
});

afterEach(() => {
  cleanup();
  dropAskedAhead();
  mock.restore();
});

test("a typed address is asked about once it is complete, and not again when it is analyzed", async () => {
  render(<AccountEntryForm />);
  type(SOURCE.slice(0, -1));
  await settled();
  expect(asked).toEqual([]);

  type(SOURCE);
  await waitFor(() => expect(asked).toEqual([SOURCE]));
  expect(prefetch.mock.calls).toEqual([[ANALYSIS, { kind: "full" }]]);
  expect(push).not.toHaveBeenCalled();

  await act(async () => void fireEvent.click(button()));
  await waitFor(() => expect(push).toHaveBeenCalledWith(ANALYSIS));
  expect(asked).toEqual([SOURCE]);
});

test("another address, or another network, is asked about in its place", async () => {
  render(<AccountEntryForm />);
  type(OTHER);
  await waitFor(() => expect(asked).toEqual([OTHER]));
  const first = window.__lumenwipeAskedAhead?.cancel.signal;
  type(SOURCE);
  await waitFor(() => expect(asked).toEqual([OTHER, SOURCE]));
  expect(first?.aborted).toBe(true);

  act(() => useNetworkStore.setState({ network: "mainnet" }));
  await waitFor(() => expect(window.__lumenwipeAskedAhead?.network).toBe("mainnet"));
});

test("an address taken back before its saved closes were read is not asked about", async () => {
  render(<AccountEntryForm />);
  type(SOURCE);
  type("");
  await settled();
  expect(asked).toEqual([]);
});

test("a wallet connected here is asked about once it has said which network it is on", async () => {
  const { rerender } = render(<AccountEntryForm />);
  fireEvent.click(screen.getByRole("button", { name: "Connect wallet" }));
  await settled();
  expect(asked).toEqual([]);

  wallet = { address: SOURCE, status: "connected", network: "unknown", checking: true };
  rerender(<AccountEntryForm />);
  await settled();
  expect(asked).toEqual([]);

  wallet = { address: SOURCE, status: "connected", network: "yes", checking: false };
  rerender(<AccountEntryForm />);
  await waitFor(() => expect(asked).toEqual([SOURCE]));
});

test("an address typed while a wallet is checked is asked about at once", async () => {
  wallet = { address: OTHER, status: "connected", network: "unknown", checking: true };
  render(<AccountEntryForm />);
  type(SOURCE);
  await waitFor(() => expect(asked).toEqual([SOURCE]));
});

test("crossing the button before it has an account names none", async () => {
  wallet = { address: SOURCE, status: "checking", network: "unknown", checking: true };
  const { rerender } = render(<AccountEntryForm />);
  fireEvent.pointerEnter(button());
  wallet = { address: SOURCE, status: "connected", network: "yes", checking: false };
  rerender(<AccountEntryForm />);
  await settled();
  expect(asked).toEqual([]);
});

test.each([
  ["pointed at", () => fireEvent.pointerEnter(button())],
  ["focused", () => fireEvent.focus(button())],
])(
  "a wallet from an earlier visit is asked about only when the button is %s",
  async (_how, reach) => {
    wallet = { address: SOURCE, status: "connected", network: "yes" };
    render(<AccountEntryForm />);
    await settled();
    expect(asked).toEqual([]);
    expect(prefetch).not.toHaveBeenCalled();

    reach();
    await waitFor(() => expect(asked).toEqual([SOURCE]));
  }
);

test("a wallet on another network is not asked about", async () => {
  wallet = { address: SOURCE, status: "connected", network: "no" };
  render(<AccountEntryForm />);
  fireEvent.pointerEnter(button());
  await settled();
  expect(asked).toEqual([]);
});

describe.each<[string, Partial<SessionRecord>]>([
  ["a close to continue", {}],
  [
    "a step whose outcome is unknown",
    { unconfirmed: { hash: "a".repeat(64), covers: ["MERGE"], validUntil: 1000 } },
  ],
])("an account with %s", (_which, record) => {
  const saved = sessionRecord({ sourceAddress: SOURCE, updatedAt: now, ...record });

  test("is left to its own page", async () => {
    stubSavedCloses([saved]);
    render(<AccountEntryForm />);
    type(SOURCE);
    await settled();
    await act(async () => void fireEvent.click(button()));
    await waitFor(() => expect(push).toHaveBeenCalledWith(ANALYSIS));
    expect(asked).toEqual([]);
  });

  test("loses what was asked before another tab saved it", async () => {
    render(<AccountEntryForm />);
    type(SOURCE);
    await waitFor(() => expect(asked).toEqual([SOURCE]));
    const signal = window.__lumenwipeAskedAhead?.cancel.signal;
    stubSavedCloses([saved]);
    await act(async () => void fireEvent.click(button()));
    await waitFor(() => expect(push).toHaveBeenCalledWith(ANALYSIS));
    expect(signal?.aborted).toBe(true);
    expect(window.__lumenwipeAskedAhead).toBeUndefined();
  });
});
