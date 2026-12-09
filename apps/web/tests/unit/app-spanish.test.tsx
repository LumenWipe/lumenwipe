import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import type { ReactElement } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Keypair } from "@stellar/stellar-sdk";
import * as navigation from "next/navigation";
import AccountEntryForm from "@/components/account-entry/AccountEntryForm";
import SecretKeyInput from "@/components/account-entry/SecretKeyInput";
import NavBar from "@/components/layout/NavBar";
import NetworkBadge from "@/components/layout/NetworkBadge";
import PlanView from "@/components/plan/PlanView";
import RiskDisclaimerModal from "@/components/RiskDisclaimerModal";
import WalletConnectPanel from "@/components/wallet/WalletConnectPanel";
import * as walletKit from "@/hooks/useWalletKitConnection";
import type { AssetConvertibility, ClaimableBalanceDecision } from "@/lib/api/plan-adapters";
import type { Locale } from "@/lib/i18n/locale";
import { LocaleProvider } from "@/lib/i18n/locale-context";
import { useDemolishStore } from "@/store/demolish";
import { freshAccount } from "./fixtures/account";
import { walletConnection } from "./fixtures/wallet-connection";
import { LeaveGuardProvider } from "@/components/layout/LeaveGuard";

const SOURCE = Keypair.random().publicKey();
const SIGNER = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();
const CONTRACT = "CBI7UCH5KGSVQRO5H4SUCZUTZABCITZLRHQQZTWL2TK4RZ72TAR6IHRV";

// Words that only English copy carries. The fixtures below hold no text of their own, so any of
// these in a Spanish render is a string that was not moved to the dictionary. Protocol terms the
// Spanish copy keeps in English (docs/contributing/localization.mdx) are taken out first.
const ENGLISH = /\b(?:the|and|your|will|this|with|from|that|cannot|account|balance|before)\b/i;
const KEPT_IN_ENGLISH = /\b(?:relay account|account merge)\b/gi;

function shownText(): string {
  const attributes = [...document.body.querySelectorAll("[aria-label], [placeholder], [title]")]
    .flatMap((el) => ["aria-label", "placeholder", "title"].map((a) => el.getAttribute(a)))
    .filter((value): value is string => value !== null);
  return [document.body.textContent ?? "", ...attributes].join("\n").replace(KEPT_IN_ENGLISH, "");
}

async function show(ui: ReactElement, locale: Locale): Promise<void> {
  await act(async () => {
    render(<LocaleProvider locale={locale}>{ui}</LocaleProvider>);
  });
}

const account = freshAccount(SOURCE, {
  dataEntries: [{ key: "k1", value: "v" }],
  signers: [
    { key: SOURCE, weight: 1, type: "ed25519_public_key" },
    { key: SIGNER, weight: 1, type: "ed25519_public_key" },
  ],
  thresholds: { low: 0, med: 2, high: 2 },
  trustlines: [
    {
      asset: `NORT:${ISSUER}`,
      code: "NORT",
      issuer: ISSUER,
      balance: "5",
      authorized: true,
      authorization: "authorized",
      clawbackEnabled: true,
    },
  ],
  openOffers: [{ id: "7", selling: `NORT:${ISSUER}`, buying: "native", amount: "1", price: "2" }],
});

const CONVERSIONS: AssetConvertibility[] = [
  {
    asset: `NORT:${ISSUER}`,
    code: "NORT",
    issuer: ISSUER,
    balance: "5",
    convertible: false,
    clawbackEnabled: true,
  },
  {
    asset: `SWAP:${ISSUER}`,
    code: "SWAP",
    issuer: ISSUER,
    balance: "3",
    convertible: true,
    quote: { estimatedReceive: "20000000", minAmountOut: "19000000" },
  },
  {
    asset: CONTRACT,
    code: "XTAR",
    balance: "250",
    convertible: true,
    token: {
      contract: CONTRACT,
      symbol: "XTAR",
      decimals: 7,
      rawBalance: "2500000000",
      arrivesFromExit: false,
      quote: {
        amountOut: "50000000",
        minAmountOut: "49750000",
        platform: "aggregator",
        route: ["soroswap"],
        provider: "soroswap",
        priceImpactBps: 2_450,
        flags: ["high_impact", "provider_disagreement"],
        runnerUp: { provider: "xbull", amountOut: "40000000", minAmountOut: "39000000" },
      },
    },
  },
];

function claim(id: string, offered: ClaimableBalanceDecision["offered"]): ClaimableBalanceDecision {
  return {
    balanceId: id,
    asset: `CLMT:${ISSUER}`,
    code: "CLMT",
    amount: "3",
    currentlyClaimable: offered.includes("claim"),
    predicate: { type: "unconditional" },
    offered,
    unclaimableNote: null,
  };
}

const CLAIMS = [
  claim("a", ["claim", "forfeit"]),
  claim("b", ["add_trustline_then_claim", "forfeit"]),
  claim("c", ["forfeit"]),
];

beforeEach(() => {
  useDemolishStore.getState().reset();
  spyOn(navigation, "useRouter").mockImplementation(
    () => ({ push: () => {}, replace: () => {} }) as never
  );
  spyOn(navigation, "usePathname").mockImplementation(() => "/testnet");
  spyOn(walletKit, "useWalletKitConnection").mockImplementation(() =>
    walletConnection({ status: "connected", network: "unknown", verified: true })
  );
});

afterEach(() => {
  cleanup();
  mock.restore();
  try {
    window.sessionStorage.clear();
  } catch {
    // Nothing stored to clear.
  }
});

async function planView(locale: Locale): Promise<void> {
  await show(
    <PlanView
      account={account}
      conversions={CONVERSIONS}
      claimableBalanceDecisions={CLAIMS}
      leavablePositions={[]}
      blockers={[]}
      planFeeStroops="1000"
      network="testnet"
      onRefresh={() => {}}
      loading={false}
    />,
    locale
  );
}

test("the plan, its decisions and the destination read in Spanish", async () => {
  await planView("es");
  for (const option of screen.getAllByRole("radio")) {
    await act(async () => {
      fireEvent.click(option);
    });
  }
  const text = shownText();
  expect(text).toContain("Lo que hará este cierre");
  expect(text).toContain("Qué pasa con NORT");
  expect(text).toContain("Dirección de destino");
  expect(ENGLISH.exec(text)?.[0]).toBeUndefined();
});

test("the same plan in English is unchanged", async () => {
  await planView("en");
  const text = shownText();
  expect(text).toContain("What this close will do");
  expect(text).toContain("What happens to NORT");
  expect(text).toContain("Destination address");
});

test("the entry form, wallet panel and key field read in Spanish", async () => {
  await show(
    <>
      <AccountEntryForm />
      <WalletConnectPanel
        connection={walletConnection({ status: "connected", network: "unknown", verified: true })}
        signingNetwork="testnet"
      />
      <SecretKeyInput secretKeyRef={{ current: "" }} />
      <NetworkBadge network="mainnet" detailed />
    </>,
    "es"
  );
  const text = shownText();
  expect(text).toContain("Cuenta a cerrar");
  expect(text).toContain("Tu clave secreta nunca sale de tu navegador");
  expect(text).toContain("MAINNET: fondos reales");
  expect(ENGLISH.exec(text)?.[0]).toBeUndefined();
});

test("the header and the risk notice read in Spanish", async () => {
  await show(
    <LeaveGuardProvider>
      <RiskDisclaimerModal>
        <NavBar network="testnet" />
      </RiskDisclaimerModal>
    </LeaveGuardProvider>,
    "es"
  );
  const text = shownText();
  expect(text).toContain("Entiendo, continuar");
  expect(text).toContain("Historial de cierres");
  expect(ENGLISH.exec(text)?.[0]).toBeUndefined();
});
