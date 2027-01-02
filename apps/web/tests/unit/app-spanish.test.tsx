import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { Suspense, type ReactElement } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  Account,
  Address,
  Asset,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";
import type { AuthState } from "@pollar/core";
import * as pollarReact from "@pollar/react";
import NetworkError from "@/app/(app)/[network]/error";
import AllowancesPage from "@/app/(app)/[network]/allowances/page";
import RevokeAllowanceModal from "@/components/allowances/RevokeAllowanceModal";
import ApiKeysClient from "@/components/api-keys/ApiKeysClient";
import ApiKeysPanel from "@/components/api-keys/ApiKeysPanel";
import EmailSignIn, { type EmailCodeClient } from "@/components/api-keys/EmailSignIn";
import PollarOption from "@/components/api-keys/PollarOption";
import PollarSignIn from "@/components/api-keys/PollarSignIn";
import CosignStation from "@/components/cosign/CosignStation";
import PreAuthTxInput from "@/components/execution/PreAuthTxInput";
import { serializeCosignArtifact } from "@/lib/cosign/artifact";
import { fingerprintOf } from "@/lib/cosign/station-checks";
import { ALLOWANCES } from "@/lib/i18n/messages/app/allowances";
import { API_KEYS } from "@/lib/i18n/messages/app/api-keys";
import { COSIGN } from "@/lib/i18n/messages/app/cosign";
import { EXECUTE } from "@/lib/i18n/messages/app/execute";
import * as recovery from "@/lib/session/recovery";
import { toHex } from "@/lib/stellar/hex";
import * as walletKitClient from "@/lib/wallet-kit/client";
import type { Allowance } from "@/types/allowance";
import type { PlannedStep, StepStatus, StepType } from "@/types/plan";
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
import { ENGLISH, shownText } from "./fixtures/spanish-text";

const SOURCE = Keypair.random().publicKey();
const SIGNER = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();
const CONTRACT = "CBI7UCH5KGSVQRO5H4SUCZUTZABCITZLRHQQZTWL2TK4RZ72TAR6IHRV";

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
  expect(text).toContain("¿A dónde lo envías?");
  expect(text).toContain("Dirección de depósito");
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
  expect(text).toContain("¿Qué cuenta quieres cerrar?");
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
  expect(text).toContain("Cerrar una cuenta no se puede deshacer");
  expect(text).toContain("Entendido");
  expect(text).toContain("Historial de cierres");
  expect(ENGLISH.exec(text)?.[0]).toBeUndefined();
});

async function clickButton(name: string | RegExp): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
}

async function typeInto(name: string | RegExp, value: string): Promise<void> {
  await act(async () => {
    fireEvent.change(screen.getByRole("textbox", { name }), { target: { value } });
  });
}

/** Fails on any English left in the screen's text or its labels. */
function expectSpanish(): string {
  const text = shownText();
  expect(ENGLISH.exec(text)?.[0]).toBeUndefined();
  return text;
}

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
    txHash: null,
    error: null,
  };
}

test("the route error page reads in Spanish, before and after a transaction may be sent", async () => {
  spyOn(console, "error").mockImplementation(() => {});
  spyOn(navigation, "useParams").mockReturnValue({ network: "testnet" } as never);
  const boom = Object.assign(new Error("boom"), { digest: "d1" });
  await show(<NetworkError error={boom} reset={() => {}} />, "es");
  expect(expectSpanish()).toContain("No se ha firmado ni enviado nada");
  cleanup();
  useDemolishStore.setState({
    phase: "STEP_FAILED",
    executionPlan: [step(0, "CANCEL_OFFERS", "confirmed"), step(1, "MERGE", "failed")],
    sourceAddress: SOURCE,
  });
  await show(<NetworkError error={boom} reset={() => {}} />, "es");
  expect(expectSpanish()).toContain("Puede que ya estén confirmadas algunas transacciones");
});

const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 1));
const SPENDER = StrKey.encodeContract(Buffer.alloc(32, 2));

function allowance(fields: Partial<Allowance> = {}): Allowance {
  return {
    token: TOKEN,
    tokenSymbol: "XTAR",
    tokenDecimals: 7,
    spender: SPENDER,
    spenderProtocol: "blend",
    amount: "5000000",
    expirationLedger: 1_100_000,
    sources: ["events"],
    ...fields,
  };
}

test("the allowance inspector, its rows and every empty answer read in Spanish", async () => {
  const T = ALLOWANCES.es.page;
  const answers: unknown[] = [
    {
      allowances: [allowance(), allowance({ expirationLedger: null })],
      coverage: [],
      eventsScanned: null,
      warnings: [],
    },
    {
      allowances: [],
      coverage: [
        { source: "events", status: "ok" },
        { source: "registry", status: "ok" },
      ],
      eventsScanned: null,
      warnings: [],
    },
    { allowances: [], coverage: [], eventsScanned: null, warnings: [] },
  ];
  spyOn(navigation, "useSearchParams").mockReturnValue(new URLSearchParams() as never);
  let answer = 0;
  spyOn(globalThis, "fetch").mockImplementation((async () =>
    answer === 3
      ? Promise.reject(new Error("offline"))
      : Response.json(answers[answer++])) as unknown as typeof fetch);
  await show(
    <Suspense fallback={null}>
      <AllowancesPage params={Promise.resolve({ network: "testnet" as const })} />
    </Suspense>,
    "es"
  );
  await typeInto(T.field, "nope");
  await clickButton(T.inspect);
  expect(expectSpanish()).toContain("Ingresa una dirección válida");
  const shown: string[] = [];
  for (let i = 0; i <= answers.length; i++) {
    await typeInto(T.field, SOURCE);
    await clickButton(T.inspect);
    await act(async () => {});
    shown.push(expectSpanish());
  }
  expect(shown[0]).toContain("vence en el ledger 1100000");
  expect(shown[0]).toContain("vencimiento desconocido");
  expect(shown[1]).toContain("No hay permisos vigentes");
  expect(shown[2]).toContain(
    "el escaneo de eventos de aprobación y el escaneo de contratos conocidos"
  );
  expect(shown[3]).toContain("No se pudieron leer los permisos");
});

test("the revoke dialog reads in Spanish, with each way to sign and once revoked", async () => {
  const owner = Keypair.random();
  spyOn(walletKit, "useWalletKitConnection").mockImplementation(() =>
    walletConnection({ address: SIGNER, status: "connected", network: "yes", verified: true })
  );
  spyOn(recovery, "findUnresolved").mockResolvedValue(null);
  const T = ALLOWANCES.es.revoke;
  await show(
    <RevokeAllowanceModal
      network="testnet"
      owner={owner.publicKey()}
      allowance={allowance()}
      onClose={() => {}}
      onRevoked={() => {}}
    />,
    "es"
  );
  expect(expectSpanish()).toContain("La billetera conectada no coincide con esta cuenta");
  await act(async () => {
    fireEvent.click(screen.getByRole("tab", { name: T.secretKey }));
  });
  expect(expectSpanish()).toContain("Esto deja el permiso en cero");
  let call = 0;
  spyOn(globalThis, "fetch").mockImplementation((async () =>
    call++ === 0
      ? Response.json({ transaction: revokeXdr(owner.publicKey()) })
      : Response.json({ hash: "abc123", ledger: 42 })) as unknown as typeof fetch);
  await act(async () => {
    fireEvent.change(screen.getByPlaceholderText("S..."), {
      target: { value: owner.secret() },
    });
  });
  await clickButton(T.confirm);
  await act(async () => {});
  expect(expectSpanish()).toContain(T.done);
});

function revokeXdr(owner: string): string {
  const invocation = new xdr.InvokeContractArgs({
    contractAddress: new Address(TOKEN).toScAddress(),
    functionName: "approve",
    args: [
      new Address(owner).toScVal(),
      new Address(SPENDER).toScVal(),
      nativeToScVal(BigInt(0), { type: "i128" }),
      nativeToScVal(0, { type: "u32" }),
    ],
  });
  const auth = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(invocation),
      subInvocations: [],
    }),
  });
  return new TransactionBuilder(new Account(owner, "100"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.invokeHostFunction({
        func: xdr.HostFunction.hostFunctionTypeInvokeContract(invocation),
        auth: [auth],
      })
    )
    .setTimeout(30)
    .build()
    .toXdr();
}

test("the co-sign station reads in Spanish from the account to the response", async () => {
  const master = Keypair.random();
  const cosigner = Keypair.random();
  spyOn(globalThis, "fetch").mockImplementation((async () =>
    Response.json({
      address: master.publicKey(),
      network: "testnet",
      sequence: "100",
      signers: [
        { key: master.publicKey(), weight: 1, type: "ed25519_public_key" },
        { key: cosigner.publicKey(), weight: 1, type: "ed25519_public_key" },
      ],
      thresholds: { low: 0, med: 2, high: 2 },
      authImmutable: false,
    })) as unknown as typeof fetch);
  const tx = new TransactionBuilder(new Account(master.publicKey(), "100"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.setOptions({ signer: { ed25519PublicKey: cosigner.publicKey(), weight: 0 } })
    )
    .addOperation(Operation.setOptions({ lowThreshold: 0, medThreshold: 1, highThreshold: 1 }))
    .setTimeout(300)
    .build();
  const T = COSIGN.es;
  await show(<CosignStation />, "es");
  expectSpanish();
  await act(async () => {
    fireEvent.click(screen.getByRole("radio", { name: "Testnet" }));
  });
  await typeInto(T.account.field, master.publicKey());
  await act(async () => {});
  await typeInto(T.request.paste, "{}");
  await clickButton(T.request.check);
  expectSpanish();
  await typeInto(
    T.request.paste,
    serializeCosignArtifact({
      direction: "request",
      network: "testnet",
      account: master.publicKey(),
      envelope: tx.toEnvelope().toXDR("base64"),
    })
  );
  await clickButton(T.request.check);
  await typeInto(T.summary.fingerprint, "0000000000000000");
  expect(expectSpanish()).toContain("Firmar esto le da a la clave maestra");
  await act(async () => {
    fireEvent.click(screen.getByRole("tab", { name: T.sign.secretKey }));
  });
  expectSpanish();
  await clickButton(T.sign.keyAnyway);
  await act(async () => {
    fireEvent.change(screen.getByPlaceholderText("S..."), {
      target: { value: cosigner.secret() },
    });
  });
  await typeInto(T.summary.fingerprint, fingerprintOf(toHex(tx.hash())));
  expect(expectSpanish()).toContain(T.sign.keyLoaded);
  await clickButton(T.sign.sign);
  await act(async () => {});
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: async () => {} },
    configurable: true,
  });
  await clickButton(T.response.copy);
  expect(expectSpanish()).toContain(T.response.copied);
});

const KEY_RECORD = {
  id: "a".repeat(64),
  createdAt: "2026-01-15T12:00:00.000Z",
  revokedAt: null,
  rotatedFrom: null,
  label: null,
  networks: null,
  lastUsedAt: null,
  usage: null,
};

function integrator(table: Record<string, { status: number; body?: unknown }>): void {
  spyOn(globalThis, "fetch").mockImplementation((async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${String(url).replace("/api/integrator/", "")}`;
    const reply = table[key] ?? { status: 500 };
    return Response.json(reply.body ?? {}, { status: reply.status });
  }) as unknown as typeof fetch);
}

const UNAUTHORIZED = {
  status: 401,
  body: { error: { code: "unauthorized", message: "Unauthorized." } },
};

test("the API keys page reads in Spanish, signed out and with each notice", async () => {
  integrator({ "GET auth/session": UNAUTHORIZED });
  const T = API_KEYS.es;
  await show(<ApiKeysClient />, "es");
  expect(expectSpanish()).toContain(T.page.title);
  await act(async () => {
    fireEvent.click(screen.getByText(T.panel.contractSummary));
  });
  await typeInto(T.contract.account, "nope");
  await clickButton(T.contract.getChallenge);
  expect(expectSpanish()).toContain(T.contract.problems.address);
  cleanup();
  integrator({
    "GET auth/session": {
      status: 503,
      body: { error: { code: "integrator_api_not_configured", message: "Off." } },
    },
  });
  await show(<ApiKeysPanel pollar={PollarOption} />, "es");
  expect(expectSpanish()).toContain(T.panel.unavailableTitle);
  expect(screen.getByRole("button", { name: T.accounts.choose })).toBeTruthy();
  cleanup();
  integrator({ "GET auth/session": UNAUTHORIZED });
  spyOn(walletKitClient, "ensureWalletKitInitialized").mockImplementation(
    async () =>
      ({ authModal: async () => ({ address: SOURCE }) }) as unknown as Awaited<
        ReturnType<typeof walletKitClient.ensureWalletKitInitialized>
      >
  );
  spyOn(walletKitClient, "selectedWalletId").mockImplementation(() => "albedo");
  await show(<ApiKeysPanel />, "es");
  await clickButton(T.panel.signInWallet);
  expect(expectSpanish()).toContain(T.panel.unsupportedTitle("Albedo"));
});

test("the API keys page reads in Spanish once signed in, with a key and a refused one", async () => {
  integrator({
    "GET auth/session": {
      status: 200,
      body: { address: SOURCE, expiresAt: new Date(Date.now() + 1_800_000).toISOString() },
    },
    "GET keys": {
      status: 200,
      body: {
        keys: [KEY_RECORD, { ...KEY_RECORD, id: "b".repeat(64), revokedAt: KEY_RECORD.createdAt }],
        usage: { today: 1, last30Days: 2 },
      },
    },
    "POST keys": {
      status: 400,
      body: { error: { code: "key_limit_reached", message: "Limit." } },
    },
  });
  const T = API_KEYS.es;
  await show(<ApiKeysPanel />, "es");
  await act(async () => {});
  await typeInto(T.form.label, "x".repeat(65));
  await clickButton(T.form.create);
  expect(expectSpanish()).toContain(T.form.overLimit(64));
  await typeInto(T.form.label, "CI");
  await clickButton(T.form.create);
  await act(async () => {});
  await clickButton(/^Gestionar/);
  const text = expectSpanish();
  expect(text).toContain(T.form.problems.limit(5));
  expect(text).toContain(T.row.confirm);
});

test("email sign-in and the account sign-in card read in Spanish", async () => {
  const listeners = new Set<(state: AuthState) => void>();
  const client = {
    login: () => undefined,
    verifyEmailCode: () => undefined,
    cancelLogin: () => undefined,
    onAuthStateChange(cb: (next: AuthState) => void) {
      listeners.add(cb);
      cb({ step: "idle" });
      return () => listeners.delete(cb);
    },
  };
  const emit = (state: AuthState) =>
    act(() => {
      for (const cb of [...listeners]) cb(state);
    });
  const T = API_KEYS.es;
  await show(<EmailSignIn client={client as unknown as EmailCodeClient} disabled={false} />, "es");
  await typeInto(T.email.email, "owner@example.test");
  await clickButton(T.email.continue);
  emit({ step: "entering_code", clientSessionId: "s", email: "owner@example.test" } as AuthState);
  emit({
    step: "error",
    previousStep: "verifying_email_code",
    message: "x",
    errorCode: "EMAIL_CODE_EXPIRED",
  } as AuthState);
  expect(expectSpanish()).toContain(T.email.problems.expired);
  cleanup();
  spyOn(pollarReact, "PollarProvider").mockImplementation(
    (({ children }: { children: ReactElement }) =>
      children) as unknown as typeof pollarReact.PollarProvider
  );
  spyOn(pollarReact, "usePollar").mockImplementation(
    () =>
      ({
        isAuthenticated: false,
        wallet: null,
        login: () => undefined,
        logout: () => undefined,
        getClient: () => client,
        configStatus: "error",
        styles: {},
      }) as unknown as ReturnType<typeof pollarReact.usePollar>
  );
  await show(
    <PollarSignIn
      signedIn={false}
      disabled={false}
      onAccount={() => {}}
      onLogoutChange={() => {}}
    />,
    "es"
  );
  expect(expectSpanish()).toContain(T.accounts.unavailable);
});

test("a pre-authorized transaction's operations and validity read in Spanish", async () => {
  const other = Keypair.random().publicKey();
  const usdc = new Asset("USDC", other);
  const pasted = new TransactionBuilder(new Account(SOURCE, "7"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
    timebounds: { minTime: 1_800_000_000, maxTime: 1_800_000_600 },
  })
    .addOperation(Operation.changeTrust({ asset: usdc, limit: "0" }))
    .addOperation(Operation.setOptions({ signer: { ed25519PublicKey: other, weight: 0 } }))
    .addOperation(Operation.setOptions({ lowThreshold: 0, medThreshold: 1, highThreshold: 1 }))
    .addOperation(Operation.manageData({ name: "note", value: null }))
    .addOperation(Operation.payment({ destination: other, asset: usdc, amount: "2" }))
    .addOperation(
      Operation.invokeContractFunction({
        contract: TOKEN,
        function: "transfer",
        args: [
          nativeToScVal(SOURCE, { type: "address" }),
          nativeToScVal(other, { type: "address" }),
          nativeToScVal(BigInt(10), { type: "i128" }),
        ],
      })
    )
    .addOperation(Operation.bumpSequence({ bumpTo: "100" }))
    .addOperation(Operation.accountMerge({ destination: other }))
    .build()
    .toXdr();
  const T = EXECUTE.es.preAuth;
  await show(
    <PreAuthTxInput
      signer={{ key: SIGNER, weight: 1, type: "preauth_tx" }}
      network="testnet"
      onSubmit={async () => ({ hash: "h" }) as never}
    />,
    "es"
  );
  await act(async () => {
    fireEvent.change(screen.getByRole("textbox", { name: T.xdrLabel }), {
      target: { value: pasted },
    });
  });
  await clickButton(T.review);
  const text = expectSpanish();
  expect(text).toContain("Quitar la trustline de USDC:");
  expect(text).toContain("Operación no reconocida (bumpSequence)");
  expect(text).toContain("desde 2027-01-15 08:00:00 UTC hasta 2027-01-15 08:10:00 UTC");
});
