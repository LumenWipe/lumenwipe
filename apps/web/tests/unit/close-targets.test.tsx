import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { Keypair } from "@stellar/stellar-sdk";
import * as navigation from "next/navigation";
import type { ReactElement } from "react";
import { explorerTxUrl } from "@/config/networks";
import Receipt from "@/components/receipt/Receipt";
import ReceiptHeadline from "@/components/receipt/ReceiptHeadline";
import ReviewView from "@/components/review/ReviewView";
import { CloseTargets } from "@/components/ui/close-targets";
import { activeRegistry } from "@/lib/exchange-registry";
import type { Locale } from "@/lib/i18n/locale";
import { LocaleProvider } from "@/lib/i18n/locale-context";
import { EXECUTE } from "@/lib/i18n/messages/app/execute";
import { memoLine } from "@/lib/plan/destination-kind";
import { useDemolishStore } from "@/store/demolish";
import { useNetworkStore } from "@/store/network";
import type { ReceiptRecord } from "@/types/history";
import type { PlannedStep } from "@/types/plan";
import { RECORD_VERSION } from "@/types/session";
import { fakeRouter } from "./fixtures/navigation";

const SOURCE = Keypair.random().publicKey();
const DEST = Keypair.random().publicKey();
const TEXT_MEMO = "abcdefghijklmnopqrstuvwxyz01";
const ID_MEMO = "18446744073709551615";
const MERGE_HASH = "a".repeat(64);
const OFFERS_HASH = "c".repeat(64);
const EXCHANGE = activeRegistry().entries.find((e) => e.requiresMediator && e.requiresMemo)!;
const LOCALES: Locale[] = ["en", "es"];
const CLIPPING = /\b(?:truncate|line-clamp-\d|text-ellipsis|overflow-hidden|whitespace-nowrap)\b/;

let copied: string[] = [];

beforeEach(() => {
  copied = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (value: string) => void copied.push(value) },
  });
});

afterEach(() => {
  cleanup();
  mock.restore();
});

async function show(ui: ReactElement, locale: Locale = "en"): Promise<void> {
  await act(async () => {
    render(<LocaleProvider locale={locale}>{ui}</LocaleProvider>);
  });
}

/** Nothing between the memo and the targets block clips or ellipsizes it. */
function expectNeverClipped(memo: HTMLElement): void {
  for (let el: HTMLElement | null = memo; el; el = el.parentElement) {
    expect(el.className).not.toMatch(CLIPPING);
    if (el.dataset.testid === "close-targets") return;
  }
}

describe("the close targets show the addresses and memo in full", () => {
  for (const locale of LOCALES) {
    for (const [type, value] of [
      ["text", TEXT_MEMO],
      ["id", ID_MEMO],
    ] as const) {
      test(`a ${type} memo at its longest is whole, unclipped and copyable (${locale})`, async () => {
        await show(
          <CloseTargets
            source={SOURCE}
            destination={DEST}
            destinationHeading="To"
            memo={memoLine({ memo: value, memoType: type })}
          />,
          locale
        );
        const line = screen.getByTestId("memo-line");
        const bdi = line.querySelector("bdi")!;
        expect(bdi.textContent).toBe(value);
        expect(bdi.className).toContain("break-all");
        expect(bdi.className).toContain("font-mono-address");
        expect(line.className).toContain("text-base");
        expectNeverClipped(bdi);
        const copy = within(line).getByRole("button", { name: /memo/i });
        await act(async () => fireEvent.click(copy));
        expect(copied).toEqual([value]);
      });
    }
  }

  test("each address is given whole and copies exactly", async () => {
    await show(
      <CloseTargets source={SOURCE} destination={DEST} destinationHeading="To" memo={null} />
    );
    expect(screen.getByTestId("close-source").textContent).toContain(SOURCE);
    expect(screen.getByTestId("close-destination").textContent).toContain(DEST);
    expect(screen.queryByTestId("memo-line")).toBeNull();
    for (const button of screen.getAllByRole("button")) {
      await act(async () => fireEvent.click(button));
    }
    expect(copied).toEqual([SOURCE, DEST]);
  });
});

const MERGE: PlannedStep = {
  index: 0,
  type: "MERGE",
  title: "Merge account",
  description: "",
  operationCount: 1,
  estimatedFeeLumens: "0.0000100",
  txXdr: null,
  status: "pending",
  txHash: null,
  error: null,
};

describe("the review leads with the account and destination", () => {
  for (const locale of LOCALES) {
    test(`both addresses are in full in the top block at body size (${locale})`, async () => {
      spyOn(navigation, "useRouter").mockImplementation(() => fakeRouter());
      useNetworkStore.setState({ network: "testnet" });
      useDemolishStore.getState().reset();
      useDemolishStore.getState().setPlan([MERGE]);
      useDemolishStore.getState().setPhase("PREFLIGHT_COMPLETE");
      useDemolishStore.getState().setAddresses(SOURCE, EXCHANGE.address, ID_MEMO, "id");
      await show(<ReviewView network="testnet" />, locale);
      const hero = screen.getByTestId("review-hero");
      const targets = within(hero).getByTestId("close-targets");
      expect(within(targets).getByTestId("close-source").textContent).toContain(SOURCE);
      expect(within(targets).getByTestId("close-destination").textContent).toContain(
        EXCHANGE.address
      );
      expect(within(targets).getByTestId("memo-line").textContent).toContain(ID_MEMO);
      for (const address of targets.querySelectorAll(".font-mono-address")) {
        expect(address.parentElement!.className).toMatch(/\btext-base\b/);
      }
    });
  }
});

function record(over: Partial<ReceiptRecord> = {}): ReceiptRecord {
  return {
    version: RECORD_VERSION,
    id: "r-1",
    network: "testnet",
    sourceAddress: SOURCE,
    destinationAddress: DEST,
    mediatorRequired: false,
    outcome: "closed",
    completedAt: "2026-11-07T10:30:00.000Z",
    memo: { text: null, type: null },
    transactions: [
      { txHash: OFFERS_HASH, label: "Offers", stepTypes: ["CANCEL_OFFERS"], stepTitles: ["x"] },
      { txHash: MERGE_HASH, label: "Merge", stepTypes: ["MERGE"], stepTitles: ["Merge"] },
    ],
    titlesLocale: "en",
    groups: null,
    feeLumens: "0.0000200",
    receivedLumens: "12.5000000",
    ...over,
  };
}

const RECEIVED = { state: "recorded", lumens: "12.5000000" } as const;

describe("the finished screen says where the funds landed", () => {
  test("a wallet close links once, to the merge into the destination", async () => {
    await show(<ReceiptHeadline record={record()} received={RECEIVED} onRetry={() => {}} />);
    expect(screen.getByText("Sent to")).toBeDefined();
    const links = within(screen.getByTestId("credited")).getAllByRole("link");
    expect(links).toHaveLength(1);
    expect(links[0].getAttribute("href")).toBe(explorerTxUrl("testnet", MERGE_HASH));
    expect(links[0].textContent).toContain("View the merge into the destination");
    expect(screen.queryByText(/relay account's balance/)).toBeNull();
  });

  for (const locale of LOCALES) {
    test(`a relay close names the exchange, its memo, and the one transaction that paid it (${locale})`, async () => {
      const relayed = record({
        destinationAddress: EXCHANGE.address,
        mediatorRequired: true,
        memo: { text: ID_MEMO, type: "id" },
      });
      await show(
        <ReceiptHeadline record={relayed} received={RECEIVED} onRetry={() => {}} />,
        locale
      );
      const credited = screen.getByTestId("credited");
      expect(credited.textContent).toContain(EXCHANGE.name);
      const links = within(credited).getAllByRole("link");
      expect(links).toHaveLength(1);
      expect(links[0].getAttribute("href")).toBe(explorerTxUrl("testnet", MERGE_HASH));
      expect(links[0].textContent).toContain(EXCHANGE.name);
      expect(screen.getByTestId("memo-line").textContent).toContain(ID_MEMO);
      expect(screen.getByText(locale === "en" ? "Sent to" : "Enviado a")).toBeDefined();
    });
  }

  test("no link while the record holds no merge hash", async () => {
    await show(
      <ReceiptHeadline
        record={record({ transactions: [] })}
        received={RECEIVED}
        onRetry={() => {}}
      />
    );
    expect(screen.queryByTestId("credited")).toBeNull();
  });
});

test("an unfinished receipt's summary gives the memo in full with a copy button", async () => {
  const unfinished = record({ outcome: "incomplete", memo: { text: TEXT_MEMO, type: "text" } });
  await show(
    <Receipt record={unfinished} banner={null} received={RECEIVED} onRetryReceived={() => {}} />
  );
  const memo = screen.getByTestId("receipt-memo");
  expect(memo.querySelector("bdi")!.textContent).toBe(TEXT_MEMO);
  expect(memo.querySelector("bdi")!.className).toContain("break-all");
  await act(async () => fireEvent.click(within(memo).getByRole("button")));
  expect(copied).toEqual([TEXT_MEMO]);
});

test("a sponsored entry is named with the article its word takes", () => {
  for (const [kind, phrase] of Object.entries(EXECUTE.en.operations.sponsored)) {
    const [article, word] = phrase.split(" ");
    expect({ kind, article }).toEqual({ kind, article: /^[aeiou]/i.test(word) ? "an" : "a" });
  }
});
