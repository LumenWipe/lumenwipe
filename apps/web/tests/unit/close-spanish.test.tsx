import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import type { ReactElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Keypair } from "@stellar/stellar-sdk";
import * as navigation from "next/navigation";
import AnalyzePage from "@/app/(app)/[network]/analyze/page";
import CompletionReceipt from "@/components/complete/CompletionReceipt";
import CosignExchange from "@/components/execution/CosignExchange";
import ExecutionWizard from "@/components/execution/ExecutionWizard";
import HistoryPanel from "@/components/history/HistoryPanel";
import { LeaveGuardProvider } from "@/components/layout/LeaveGuard";
import SavedReceipt from "@/components/receipt/SavedReceipt";
import ReviewView from "@/components/review/ReviewView";
import * as closeExecution from "@/hooks/useCloseExecution";
import type { SignatureStatus } from "@/hooks/useCloseExecution";
import * as walletKit from "@/hooks/useWalletKitConnection";
import type { Locale } from "@/lib/i18n/locale";
import { LocaleProvider } from "@/lib/i18n/locale-context";
import { buildReceiptRecord } from "@/lib/receipt/build-record";
import { receiptCsv, receiptJson } from "@/lib/receipt/export";
import * as closeRecord from "@/lib/session/close-record";
import * as history from "@/lib/session/history";
import * as recovery from "@/lib/session/recovery";
import { useDemolishStore } from "@/store/demolish";
import { useNetworkStore } from "@/store/network";
import type { ReceiptRecord } from "@/types/history";
import type { PlannedStep, StepStatus, StepType } from "@/types/plan";
import { freshAccount } from "./fixtures/account";
import { fakeFetch } from "./fixtures/fetch";
import { closeExecution as closeExecutionState } from "./fixtures/close-execution";
import { stubUnchangedRefresh } from "./fixtures/fresh-plan";
import { ENGLISH, shownText } from "./fixtures/spanish-text";
import { walletConnection } from "./fixtures/wallet-connection";

const SOURCE = Keypair.random().publicKey();
const SIGNER = Keypair.random().publicKey();
const DEST = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();

function step(index: number, type: StepType, status: StepStatus): PlannedStep {
  return {
    index,
    type,
    title: type,
    description: "",
    operationCount: 1,
    estimatedFeeLumens: "0.0000100",
    txXdr: null,
    status,
    txHash: status === "confirmed" ? `${index}`.repeat(64) : null,
    error: null,
  };
}

const PENDING = [step(0, "CANCEL_OFFERS", "pending"), step(1, "MERGE", "pending")];
const MERGED = [step(0, "CANCEL_OFFERS", "confirmed"), step(1, "MERGE", "confirmed")];

const account = freshAccount(SOURCE, {
  dataEntries: [{ key: "k1", value: "v" }],
  signers: [
    { key: SOURCE, weight: 1, type: "ed25519_public_key" },
    { key: SIGNER, weight: 1, type: "ed25519_public_key" },
  ],
  trustlines: [
    {
      asset: `NORT:${ISSUER}`,
      code: "NORT",
      issuer: ISSUER,
      balance: "5",
      authorized: true,
      authorization: "authorized",
      clawbackEnabled: false,
    },
  ],
  openOffers: [{ id: "7", selling: `NORT:${ISSUER}`, buying: "native", amount: "1", price: "2" }],
});

function seed(store: Partial<ReturnType<typeof useDemolishStore.getState>>): void {
  useDemolishStore.getState().setAddresses(SOURCE, DEST);
  useDemolishStore.setState({
    accountState: account,
    assetDispositions: { [`NORT:${ISSUER}`]: "issuer" },
    sessionId: "s",
    ...store,
  });
}

async function show(ui: ReactElement, locale: Locale): Promise<void> {
  await act(async () => {
    render(
      <LocaleProvider locale={locale}>
        <LeaveGuardProvider>{ui}</LeaveGuardProvider>
      </LocaleProvider>
    );
  });
}

function stubExecution(overrides: Parameters<typeof closeExecutionState>[0] = {}): void {
  spyOn(closeExecution, "useCloseExecution").mockImplementation(() =>
    closeExecutionState(overrides)
  );
}

function expectSpanish(): string {
  const text = shownText();
  expect(ENGLISH.exec(text)?.[0]).toBeUndefined();
  return text;
}

beforeEach(() => {
  useDemolishStore.getState().reset();
  spyOn(console, "error").mockImplementation(() => {});
  spyOn(navigation, "useRouter").mockImplementation(
    () => ({ push: () => {}, replace: () => {} }) as never
  );
  spyOn(navigation, "usePathname").mockImplementation(() => "/testnet/execute");
  spyOn(walletKit, "useWalletKitConnection").mockImplementation(() =>
    walletConnection({ status: "connected", network: "yes", verified: true })
  );
  spyOn(recovery, "readUnresolved").mockResolvedValue(null);
  spyOn(recovery, "cleanupSession").mockResolvedValue(undefined);
  spyOn(closeRecord, "saveCloseSession").mockResolvedValue("s");
  spyOn(history, "saveHistory").mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  mock.restore();
});

test("the review reads in Spanish, and in English as before", async () => {
  seed({ phase: "PREFLIGHT_COMPLETE", executionPlan: PENDING, planPreparedAt: Date.now() });
  stubUnchangedRefresh();
  await show(<ReviewView network="testnet" />, "es");
  const text = expectSpanish();
  expect(text).toContain("Qué pasa después");
  expect(text).toContain("Antes de que firmes cada transacción");
  expect(text).toContain("Se devuelve a su emisor");
  expect(screen.getByRole("link", { name: /Términos de uso/ }).getAttribute("href")).toBe(
    "/es/terms"
  );
  cleanup();

  await show(<ReviewView network="testnet" />, "en");
  expect(shownText()).toContain("You sign each transaction; nothing more is sent until you do.");
  expect(screen.getByRole("link", { name: /Terms of Use/ }).getAttribute("href")).toBe("/terms");
});

test("the signing screen reads in Spanish before the first signature", async () => {
  seed({ phase: "STEP_EXECUTING", executionPlan: PENDING });
  stubExecution();
  await show(<ExecutionWizard network="testnet" />, "es");
  const text = expectSpanish();
  expect(text).toContain("Firma y ejecuta el cierre");
  expect(text).toContain("Tu clave nunca sale de este dispositivo");
});

test("a stored notice is worded in the language it is shown in", async () => {
  seed({ phase: "STEP_FAILED", executionPlan: PENDING, lastError: { key: "signerUnknown" } });
  stubExecution();
  await show(<ExecutionWizard network="testnet" />, "es");
  expect(expectSpanish()).toContain("no es uno de los signers conocidos de esta cuenta");
  cleanup();

  await show(<ExecutionWizard network="testnet" />, "en");
  expect(shownText()).toContain("isn't one of this account's known signers");
});

test("a plan discarded mid-close is explained on analyze in the language shown", async () => {
  useNetworkStore.setState({ network: "testnet" });
  spyOn(navigation, "useSearchParams").mockImplementation(() => new URLSearchParams() as never);
  spyOn(globalThis, "fetch").mockImplementation(
    fakeFetch(async (url) => {
      if (url.includes("/account/")) return Response.json(freshAccount(SOURCE));
      if (url.includes("/close/plan")) {
        return Response.json({ status: "ready", blockers: [], steps: [], decisionPoints: [] });
      }
      return Response.json({});
    })
  );
  const params = Object.assign(Promise.resolve({ network: "testnet" as const }), {
    status: "fulfilled",
    value: { network: "testnet" as const },
  });
  for (const [locale, sentence] of [
    ["es", "Tu cuenta cambió mientras se preparaba el cierre"],
    ["en", "Your account changed while the close was being prepared"],
  ] as const) {
    seed({ phase: "IDLE" });
    useDemolishStore.getState().discardPlan({ key: "planChanged" });
    await show(<AnalyzePage params={params} />, locale);
    await waitFor(() => expect(shownText()).toContain(sentence));
    cleanup();
  }
});

test("a notice that arrived worded is shown as it arrived", async () => {
  seed({ phase: "STEP_FAILED", executionPlan: PENDING, lastError: { text: "Texto de la API." } });
  stubExecution();
  await show(<ExecutionWizard network="testnet" />, "es");
  expect(shownText()).toContain("Texto de la API.");
});

test("a close paused for more signatures, and the one in progress, read in Spanish", async () => {
  const status: SignatureStatus = {
    requiredWeight: 3,
    accumulatedWeight: 1,
    contributed: [{ key: SOURCE, weight: 1, type: "ed25519_public_key" }],
    remainingSigners: [
      { key: `X${"A".repeat(55)}`, weight: 1, type: "hash_x" },
      { key: `T${"B".repeat(55)}`, weight: 1, type: "preauth_tx" },
    ],
    notice: null,
  };
  seed({
    phase: "STEP_FAILED",
    executionPlan: PENDING,
    lastError: { key: "weightNeeded", params: { weight: 2 } },
  });
  stubExecution({ signatureStatus: status });
  await show(<ExecutionWizard network="testnet" />, "es");
  expect(expectSpanish()).toContain("Este es un signer hash(x)");
  cleanup();

  seed({ phase: "STEP_EXECUTING", executionPlan: PENDING });
  stubExecution({
    progress: { wait: "wallet", position: { n: 1, total: 2, atLeast: false }, since: Date.now() },
    signingPrompt: {
      walletId: null,
      hash: "a".repeat(64),
      summary: { mergeDestination: DEST, operationCount: 3 },
    },
  });
  await show(<ExecutionWizard network="testnet" />, "es");
  const text = expectSpanish();
  expect(text).toContain("Transacción 1 de 2: apruébala en tu billetera");
  expect(text).toContain("Qué te pide firmar tu billetera");
});

test("signing on another device reads in Spanish", async () => {
  await show(
    <CosignExchange
      status={{
        export: {
          available: true,
          request: "{}",
          hash: "c".repeat(64),
          maxTime: Math.floor(Date.now() / 1000) + 600,
        },
        collectedWeight: 1,
        ready: true,
      }}
      requiredWeight={2}
      onImport={() => ({ key: "responseUnreadable" })}
      onContinue={() => {}}
      onRebuild={() => {}}
      canRebuild
      disabled={false}
    />,
    "es"
  );
  fireEvent.change(screen.getByRole("textbox", { name: "O pega una respuesta" }), {
    target: { value: "{}" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Agregar la respuesta" }));
  const text = expectSpanish();
  expect(text).toContain("No se pudo leer esta respuesta");
  expect(text).toContain("Ya hay firmas suficientes para continuar.");
});

test("the finished close and its receipt read in Spanish", async () => {
  seed({ phase: "COMPLETE", executionPlan: MERGED });
  await show(<CompletionReceipt network="testnet" />, "es");
  const text = expectSpanish();
  expect(text).toContain("Cuenta cerrada");
  expect(text).toContain("NORT → devuelto al emisor");
  expect(text).toContain("Se hizo el merge de la cuenta");
  expect(text).toContain("Cancelar las offers");
  expect(text).toContain("Hacer el merge de la cuenta");
});

test("a close that did not finish reads in Spanish", async () => {
  seed({ phase: "STEP_FAILED", executionPlan: [MERGED[0]!, step(1, "MERGE", "failed")] });
  await show(<CompletionReceipt network="testnet" />, "es");
  expect(expectSpanish()).toContain("La cuenta todavía existe.");
});

function savedRecord(): ReceiptRecord {
  seed({ phase: "COMPLETE", executionPlan: MERGED });
  const record = buildReceiptRecord(useDemolishStore.getState(), {
    id: "r1",
    network: "testnet",
    completedAt: "2026-11-01T09:30:00.000Z",
  })!;
  useDemolishStore.getState().reset();
  return record;
}

test("a receipt reopened from the history, and the history, read in Spanish", async () => {
  const record = savedRecord();
  spyOn(history, "getHistory").mockResolvedValue(record);
  spyOn(history, "listHistory").mockResolvedValue([record]);
  await show(<SavedReceipt network="testnet" id="r1" />, "es");
  expect(expectSpanish()).toContain("Signers quitados");
  cleanup();

  await show(<HistoryPanel onClose={() => {}} />, "es");
  const text = expectSpanish();
  expect(text).toContain("Historial de cierres");
  expect(text).toContain("1 nov 2026");
});

test("a receipt saved before groups carried a key shows the English it was saved with", async () => {
  const record = savedRecord();
  const old: ReceiptRecord = {
    ...record,
    groups: record.groups!.map(({ key: _key, ...group }) => group),
    transactions: [
      {
        txHash: "e".repeat(64),
        label: "Merge account into GDEST",
        stepTypes: ["MERGE"],
        stepTitles: [],
      },
    ],
  };
  spyOn(history, "getHistory").mockResolvedValue(old);
  await show(<SavedReceipt network="testnet" id="r1" />, "es");
  const text = shownText();
  expect(text).toContain("Signers removed");
  expect(text).toContain("NORT → returned to issuer");
  expect(text).toContain("Merge account into GDEST");
  expect(text).toContain("Cuenta cerrada");
});

test("the downloaded files are the same whatever language the receipt is shown in", async () => {
  const record = savedRecord();
  spyOn(history, "getHistory").mockResolvedValue(record);
  const files: Blob[] = [];
  spyOn(URL, "createObjectURL").mockImplementation((blob) => {
    files.push(blob as Blob);
    return "blob:receipt";
  });
  const revoke = spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

  await show(<SavedReceipt network="testnet" id="r1" />, "es");
  fireEvent.click(screen.getByRole("button", { name: "Descargar JSON" }));
  fireEvent.click(screen.getByRole("button", { name: "Descargar CSV" }));

  const [json, csv] = await Promise.all(files.map((file) => file.text()));
  expect(json).toBe(receiptJson(record));
  expect(csv).toBe(receiptCsv(record));
  expect(json).toContain('"phase": "Merge account"');
  // The blob URLs are released after a moment: that happens here, not in a later test.
  await waitFor(() => expect(revoke).toHaveBeenCalledTimes(2), { timeout: 2_000 });
});
