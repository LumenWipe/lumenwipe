import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { Suspense, type ReactElement } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  Account,
  Address,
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
import * as navigation from "next/navigation";
import NetworkError from "@/app/(app)/[network]/error";
import AllowancesPage from "@/app/(app)/[network]/allowances/page";
import AllowanceRow from "@/components/allowances/AllowanceRow";
import RevokeAllowanceModal from "@/components/allowances/RevokeAllowanceModal";
import CosignStation from "@/components/cosign/CosignStation";
import ApiKeysClient from "@/components/api-keys/ApiKeysClient";
import ApiKeysPanel from "@/components/api-keys/ApiKeysPanel";
import ContractSignIn from "@/components/api-keys/ContractSignIn";
import CreateKeyForm from "@/components/api-keys/CreateKeyForm";
import EmailSignIn, { type EmailCodeClient } from "@/components/api-keys/EmailSignIn";
import KeyRow from "@/components/api-keys/KeyRow";
import PollarOption from "@/components/api-keys/PollarOption";
import PollarSignIn, { type PollarSignInProps } from "@/components/api-keys/PollarSignIn";
import * as walletKit from "@/hooks/useWalletKitConnection";
import * as walletKitClient from "@/lib/wallet-kit/client";
import { VARIAL_ID } from "@creit-tech/stellar-wallets-kit/modules/varial";
import { serializeCosignArtifact } from "@/lib/cosign/artifact";
import { fingerprintOf } from "@/lib/cosign/station-checks";
import { toHex } from "@/lib/stellar/hex";
import * as recovery from "@/lib/session/recovery";
import { useDemolishStore } from "@/store/demolish";
import type { Allowance } from "@/types/allowance";
import type { PlannedStep, StepStatus, StepType } from "@/types/plan";
import { fakeFetch } from "./fixtures/fetch";
import { walletConnection } from "./fixtures/wallet-connection";

// What the error page and the allowances, co-sign and API keys screens read in English, recorded
// before their copy moved to the locale dictionary. Each line is an element's text where it holds
// text of its own, then the labels, placeholders and titles a reader hears. Any change to an
// English sentence fails here.

const OWNER = Keypair.random();
const COSIGNER = Keypair.random();
const ACCOUNT = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 4));
const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 1));
const SPENDER = StrKey.encodeContract(Buffer.alloc(32, 2));
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 3));
const NAMES: Record<string, string> = {};

function name(value: string, as: string): void {
  NAMES[value] = as;
}

function nameKey(key: string, as: string): void {
  name(key, as);
  name(`${key.slice(0, 4)}…${key.slice(-4)}`, `${as.slice(0, -1)}, short>`);
  name(`${key.slice(0, 8)}…${key.slice(-8)}`, `${as.slice(0, -1)}, short>`);
}

/** The copy on screen, with the values a run draws at random named instead. */
function copy(): string[] {
  const lines: string[] = [];
  for (const el of document.body.querySelectorAll("*")) {
    if (el.tagName === "TEXTAREA") continue;
    const own = [...el.childNodes].some(
      (n) => n.nodeType === 3 && (n.textContent ?? "").trim() !== ""
    );
    if (own) lines.push((el.textContent ?? "").replace(/\s+/g, " ").trim());
    for (const attribute of ["aria-label", "placeholder", "title", "alt"]) {
      const value = el.getAttribute(attribute);
      if (value) lines.push(`${attribute}: ${value}`);
    }
  }
  return lines.map((line) =>
    Object.entries(NAMES).reduce((text, [value, as]) => text.split(value).join(as), line)
  );
}

async function show(ui: ReactElement): Promise<void> {
  await act(async () => {
    render(ui);
  });
}

async function click(label: string | RegExp): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: label }));
  });
}

async function type(label: string | RegExp, value: string): Promise<void> {
  await act(async () => {
    fireEvent.change(screen.getByRole("textbox", { name: label }), { target: { value } });
  });
}

const realFetch = globalThis.fetch;

beforeEach(() => {
  useDemolishStore.getState().reset();
  spyOn(console, "error").mockImplementation(() => {});
  spyOn(navigation, "useRouter").mockReturnValue({
    push: () => {},
    replace: () => {},
  } as never);
  nameKey(OWNER.publicKey(), "<owner>");
  nameKey(COSIGNER.publicKey(), "<cosigner>");
  name(
    new Date(RECORD.lastUsedAt).toLocaleString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }),
    "<used>"
  );
  name(
    new Date(RECORD.createdAt).toLocaleDateString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
    }),
    "<created>"
  );
});

/** A session ending at `iso`, with its end time named as the page shows it. */
function sessionUntil(iso: string): Reply {
  name(
    new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }),
    "<time>"
  );
  return { status: 200, body: { address: OWNER.publicKey(), expiresAt: iso } };
}

/** A promise the test settles when it has read the screen in between. */
function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: Error) => void;
} {
  let resolve: (value: T) => void = () => {};
  let reject: (reason: Error) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  cleanup();
  mock.restore();
  globalThis.fetch = realFetch;
});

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
    txHash: status === "confirmed" ? `hash${index}` : null,
    error: null,
  };
}

describe("the route error page in English", () => {
  beforeEach(() => {
    spyOn(navigation, "useParams").mockReturnValue({ network: "testnet" } as never);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async () => {} },
      configurable: true,
    });
  });

  test("before anything is sent, with its reference copied", async () => {
    await show(
      <NetworkError error={Object.assign(new Error("boom"), { digest: "d1" })} reset={() => {}} />
    );
    await click("Copy error reference");
    expect(copy()).toMatchInlineSnapshot(`
      [
        "Something went wrong",
        "An unexpected error occurred. Nothing has been signed or sent.",
        "ref: d1Copied",
        "aria-label: Copy error reference",
        "Copied",
        "Try again",
        "Go home",
      ]
    `);
  });

  test("once a transaction may have been sent", async () => {
    useDemolishStore.setState({
      phase: "STEP_FAILED",
      executionPlan: [step(0, "CANCEL_OFFERS", "confirmed"), step(1, "MERGE", "failed")],
      sourceAddress: ACCOUNT,
    });
    await show(<NetworkError error={new Error("boom")} reset={() => {}} />);
    expect(copy()).toMatchInlineSnapshot(`
      [
        "Something went wrong",
        "An unexpected error occurred. Some transactions may already be confirmed. Check the account on the explorer before retrying. You can resume the close from the home page, which re-reads the account first.",
        "Resume the close",
        "View the account",
        "Go home",
        "Try again",
      ]
    `);
  });
});

function allowance(fields: Partial<Allowance> = {}): Allowance {
  return {
    token: TOKEN,
    tokenSymbol: "XTAR",
    tokenDecimals: 7,
    spender: SPENDER,
    spenderProtocol: null,
    amount: "5000000",
    expirationLedger: null,
    sources: ["events"],
    ...fields,
  };
}

describe("the allowance inspector in English", () => {
  async function inspect(answer: () => Promise<Response>, address = ACCOUNT): Promise<void> {
    spyOn(navigation, "useSearchParams").mockReturnValue(new URLSearchParams() as never);
    globalThis.fetch = fakeFetch(answer);
    await show(
      <Suspense fallback={null}>
        <AllowancesPage params={Promise.resolve({ network: "testnet" as const })} />
      </Suspense>
    );
    await type("Account to inspect", address);
    await click("Inspect");
    await act(async () => {});
  }

  const ok = (body: unknown) => async () => Response.json(body);

  test("an address that is not an account", async () => {
    await inspect(ok({}), "nope");
    expect(copy()).toMatchInlineSnapshot(`
      [
        "aria-label: Back to account entry",
        "Allowance inspector",
        "Every live token approval a Stellar account has granted to a contract - a DeFi protocol, or anywhere else. Nothing here is part of closing an account; revoking an allowance only protects your balance from that spender, it never moves your funds.",
        "Account to inspect",
        "placeholder: G... (the account to inspect)",
        "Inspect",
        "Enter a valid Stellar account address (G...).",
      ]
    `);
  });

  test("a lookup that could not reach the network", async () => {
    await inspect(async () => {
      throw new Error("offline");
    });
    expect(copy()).toMatchInlineSnapshot(`
      [
        "aria-label: Back to account entry",
        "Allowance inspector",
        "Every live token approval a Stellar account has granted to a contract - a DeFi protocol, or anywhere else. Nothing here is part of closing an account; revoking an allowance only protects your balance from that spender, it never moves your funds.",
        "Account to inspect",
        "placeholder: G... (the account to inspect)",
        "Inspect",
        "Failed to read allowances. Please check your connection and try again.",
      ]
    `);
  });

  test("allowances found, one and several", async () => {
    await inspect(
      ok({
        allowances: [
          allowance({ spenderProtocol: "blend", expirationLedger: 1_100_000 }),
          allowance({ tokenSymbol: null }),
        ],
        coverage: [
          { source: "events", status: "ok" },
          { source: "registry", status: "ok" },
        ],
        eventsScanned: null,
        warnings: [{ code: "w", message: "A warning from the API." }],
      })
    );
    const several = copy();
    cleanup();
    await inspect(
      ok({ allowances: [allowance()], coverage: [], eventsScanned: null, warnings: [] })
    );
    expect([several, copy()]).toMatchInlineSnapshot(`
      [
        [
          "aria-label: Back to account entry",
          "Allowance inspector",
          "Every live token approval a Stellar account has granted to a contract - a DeFi protocol, or anywhere else. Nothing here is part of closing an account; revoking an allowance only protects your balance from that spender, it never moves your funds.",
          "Account to inspect",
          "placeholder: G... (the account to inspect)",
          "Inspect",
          "2 outstanding allowances found",
          "XTAR",
          "title: CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526",
          "→",
          "CABA…FNSZ",
          "title: CABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNSZ",
          "Blend",
          "0.5 approved",
          "0.5",
          "expires at ledger 1100000",
          "Revoke",
          "CAAQ…C526",
          "title: CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526",
          "→",
          "CABA…FNSZ",
          "title: CABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNSZ",
          "0.5 approved",
          "0.5",
          "expiration unknown",
          "Revoke",
          "A warning from the API.",
        ],
        [
          "aria-label: Back to account entry",
          "Allowance inspector",
          "Every live token approval a Stellar account has granted to a contract - a DeFi protocol, or anywhere else. Nothing here is part of closing an account; revoking an allowance only protects your balance from that spender, it never moves your funds.",
          "Account to inspect",
          "placeholder: G... (the account to inspect)",
          "Inspect",
          "1 outstanding allowance found",
          "XTAR",
          "title: CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526",
          "→",
          "CABA…FNSZ",
          "title: CABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNSZ",
          "0.5 approved",
          "0.5",
          "expiration unknown",
          "Revoke",
        ],
      ]
    `);
  });

  test("nothing found, confirmed and not", async () => {
    const empty = (coverage: unknown[]) =>
      ok({ allowances: [], coverage, eventsScanned: null, warnings: [] });
    await inspect(
      empty([
        { source: "events", status: "ok" },
        { source: "registry", status: "ok", detail: "Swept 50 of 132 pairs" },
      ])
    );
    const confirmed = copy();
    cleanup();
    await inspect(empty([]));
    const neither = copy();
    cleanup();
    await inspect(empty([{ source: "indexer", status: "ok", detail: "stopped early" }]));
    expect([confirmed, neither, copy()]).toMatchInlineSnapshot(`
      [
        [
          "aria-label: Back to account entry",
          "Allowance inspector",
          "Every live token approval a Stellar account has granted to a contract - a DeFi protocol, or anywhere else. Nothing here is part of closing an account; revoking an allowance only protects your balance from that spender, it never moves your funds.",
          "Account to inspect",
          "placeholder: G... (the account to inspect)",
          "Inspect",
          "No outstanding allowances",
          "No outstanding allowances",
          "This account has not approved any spender that is currently live.",
          "Swept 50 of 132 pairs.",
        ],
        [
          "aria-label: Back to account entry",
          "Allowance inspector",
          "Every live token approval a Stellar account has granted to a contract - a DeFi protocol, or anywhere else. Nothing here is part of closing an account; revoking an allowance only protects your balance from that spender, it never moves your funds.",
          "Account to inspect",
          "placeholder: G... (the account to inspect)",
          "Inspect",
          "Could not confirm this account",
          "Could not confirm this account",
          "Nothing outstanding was found, but the approval event scan and the known-contract scan did not cover everything it looks at. This is not a confirmation that the account is clear.",
        ],
        [
          "aria-label: Back to account entry",
          "Allowance inspector",
          "Every live token approval a Stellar account has granted to a contract - a DeFi protocol, or anywhere else. Nothing here is part of closing an account; revoking an allowance only protects your balance from that spender, it never moves your funds.",
          "Account to inspect",
          "placeholder: G... (the account to inspect)",
          "Inspect",
          "Could not confirm this account",
          "Could not confirm this account",
          "Nothing outstanding was found, but the StellarIndex scan did not cover everything it looks at. This is not a confirmation that the account is clear.",
        ],
      ]
    `);
  });

  test("a row with its expiry unknown", async () => {
    await show(<AllowanceRow allowance={allowance()} onRevoke={() => {}} />);
    expect(copy()).toMatchInlineSnapshot(`
      [
        "XTAR",
        "title: CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526",
        "→",
        "CABA…FNSZ",
        "title: CABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNSZ",
        "0.5 approved",
        "0.5",
        "expiration unknown",
        "Revoke",
      ]
    `);
  });
});

function revokeXdr(): string {
  const args = [
    new Address(OWNER.publicKey()).toScVal(),
    new Address(SPENDER).toScVal(),
    nativeToScVal(BigInt(0), { type: "i128" }),
    nativeToScVal(0, { type: "u32" }),
  ];
  const invocation = new xdr.InvokeContractArgs({
    contractAddress: new Address(TOKEN).toScAddress(),
    functionName: "approve",
    args,
  });
  const auth = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(invocation),
      subInvocations: [],
    }),
  });
  return new TransactionBuilder(new Account(OWNER.publicKey(), "100"), {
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

function dataXdr(): string {
  return new TransactionBuilder(new Account(OWNER.publicKey(), "100"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.manageData({ name: "x", value: null }))
    .setTimeout(30)
    .build()
    .toXdr();
}

describe("the revoke dialog in English", () => {
  function modal(): ReactElement {
    return (
      <RevokeAllowanceModal
        network="testnet"
        owner={OWNER.publicKey()}
        allowance={allowance({ spenderProtocol: "blend" })}
        onClose={() => {}}
        onRevoked={() => {}}
      />
    );
  }

  async function useKey(): Promise<void> {
    await act(async () => {
      fireEvent.click(screen.getByRole("tab", { name: /secret key/i }));
    });
    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText("S..."), {
        target: { value: OWNER.secret() },
      });
    });
  }

  beforeEach(() => {
    spyOn(walletKit, "useWalletKitConnection").mockImplementation(() =>
      walletConnection({ address: ACCOUNT, status: "connected", network: "yes", verified: true })
    );
    spyOn(recovery, "findUnresolved").mockResolvedValue(null);
  });

  test("asking for the owner's wallet, then a key, then refused", async () => {
    globalThis.fetch = fakeFetch(async () => Response.json({ transaction: dataXdr() }));
    await show(modal());
    const wallet = copy();
    await useKey();
    const key = copy();
    await click(/revoke allowance/i);
    await act(async () => {});
    expect([wallet, key, copy()]).toMatchInlineSnapshot(`
      [
        [
          "Revoke this allowance",
          "XTAR · 0.5",
          "aria-label: Close",
          "Token",
          "XTAR",
          "Spender",
          "CABA…FNSZ(Blend)",
          "(Blend)",
          "Amount",
          "0.5",
          "This sets the allowance to zero. The spender will no longer be able to move any of your XTAR - this does not affect your balance.",
          "aria-label: How to sign",
          "Wallet",
          "Secret key",
          "Connected: GACA…JJHP",
          "Disconnect",
          "Connected wallet doesn't match this account (<owner, short>).",
          "Revoke allowance",
        ],
        [
          "Revoke this allowance",
          "XTAR · 0.5",
          "aria-label: Close",
          "Token",
          "XTAR",
          "Spender",
          "CABA…FNSZ(Blend)",
          "(Blend)",
          "Amount",
          "0.5",
          "This sets the allowance to zero. The spender will no longer be able to move any of your XTAR - this does not affect your balance.",
          "aria-label: How to sign",
          "Wallet",
          "Secret key",
          "Secret key*",
          "*",
          "placeholder: S...",
          "aria-label: Show secret key",
          "Valid secret key",
          "Valid secret key",
          "Anyone who has this key controls the account. Your secret key never leaves your browser. It is held in memory only, never persisted, and cleared when you finish, leave, or click Forget key.",
          "Revoke allowance",
        ],
        [
          "Revoke this allowance",
          "XTAR · 0.5",
          "aria-label: Close",
          "Token",
          "XTAR",
          "Spender",
          "CABA…FNSZ(Blend)",
          "(Blend)",
          "Amount",
          "0.5",
          "This sets the allowance to zero. The spender will no longer be able to move any of your XTAR - this does not affect your balance.",
          "aria-label: How to sign",
          "Wallet",
          "Secret key",
          "Secret key*",
          "*",
          "placeholder: S...",
          "aria-label: Show secret key",
          "Valid secret key",
          "Valid secret key",
          "Anyone who has this key controls the account. Your secret key never leaves your browser. It is held in memory only, never persisted, and cleared when you finish, leave, or click Forget key.",
          "This transaction does not invoke a contract.",
          "Revoke allowance",
        ],
      ]
    `);
  });

  test("while it revokes, and once it is revoked", async () => {
    const submitted = deferred<Response>();
    let call = 0;
    globalThis.fetch = fakeFetch(async () =>
      call++ === 0 ? Response.json({ transaction: revokeXdr() }) : submitted.promise
    );
    await show(modal());
    await useKey();
    await click(/revoke allowance/i);
    const revoking = copy();
    await act(async () => {
      submitted.resolve(Response.json({ hash: "abc123", ledger: 42 }));
    });
    await act(async () => {});
    expect([revoking, copy()]).toMatchInlineSnapshot(`
      [
        [
          "Revoke this allowance",
          "XTAR · 0.5",
          "Token",
          "XTAR",
          "Spender",
          "CABA…FNSZ(Blend)",
          "(Blend)",
          "Amount",
          "0.5",
          "This sets the allowance to zero. The spender will no longer be able to move any of your XTAR - this does not affect your balance.",
          "aria-label: How to sign",
          "Wallet",
          "Secret key",
          "Secret key*",
          "*",
          "placeholder: S...",
          "aria-label: Show secret key",
          "Valid secret key",
          "Valid secret key",
          "Anyone who has this key controls the account. Your secret key never leaves your browser. It is held in memory only, never persisted, and cleared when you finish, leave, or click Forget key.",
          "Revoking…",
        ],
        [
          "Allowance revoked",
          "XTAR · 0.5",
          "aria-label: Close",
          "The allowance for CABA…FNSZ on XTAR is gone.",
          "Done",
        ],
      ]
    `);
  });
});

const ACCOUNT_BODY = {
  address: OWNER.publicKey(),
  network: "testnet",
  sequence: "100",
  signers: [
    { key: OWNER.publicKey(), weight: 1, type: "ed25519_public_key" },
    { key: COSIGNER.publicKey(), weight: 1, type: "ed25519_public_key" },
  ],
  thresholds: { low: 0, med: 2, high: 2 },
  authImmutable: false,
};

describe("the co-sign station in English", () => {
  test("from the account to the request, its summary, the key and the response", async () => {
    const read = deferred<Response>();
    globalThis.fetch = fakeFetch(async () => read.promise);
    spyOn(walletKit, "useWalletKitConnection").mockImplementation(() => walletConnection());
    const tx = new TransactionBuilder(new Account(OWNER.publicKey(), "100"), {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.setOptions({ signer: { ed25519PublicKey: COSIGNER.publicKey(), weight: 0 } })
      )
      .addOperation(Operation.setOptions({ lowThreshold: 0, medThreshold: 1, highThreshold: 1 }))
      .setTimeout(300)
      .build();
    await show(<CosignStation />);
    const empty = copy();
    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: "Testnet" }));
    });
    await type(/Account to cosign for/, OWNER.publicKey());
    const reading = copy().filter((line) => !empty.includes(line));
    await act(async () => {
      read.resolve(Response.json(ACCOUNT_BODY));
    });
    await type(/Or paste the request/, "{}");
    await click("Check request");
    const refused = copy();
    await type(
      /Or paste the request/,
      serializeCosignArtifact({
        direction: "request",
        network: "testnet",
        account: OWNER.publicKey(),
        envelope: tx.toEnvelope().toXDR("base64"),
      })
    );
    await click("Check request");
    await type(/Transaction hash characters/, "0000000000000000");
    const time = /\d+ seconds/;
    const seconds = (lines: string[]) => lines.map((line) => line.replace(time, "<n> seconds"));
    const checked = seconds(copy());
    const added = () => seconds(copy()).filter((line) => !checked.includes(line));
    await act(async () => {
      fireEvent.click(screen.getByRole("tab", { name: "Secret key" }));
    });
    const warned = added();
    await click("Use a secret key anyway");
    const field = added();
    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText("S..."), {
        target: { value: COSIGNER.secret() },
      });
    });
    await type(/Transaction hash characters/, fingerprintOf(toHex(tx.hash())));
    const loaded = added();
    await click("Sign this transaction");
    await act(async () => {});
    const response = added();
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async () => {} },
      configurable: true,
    });
    await click("Copy response");
    const copied = added();
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async () => {
          throw new Error("denied");
        },
      },
      configurable: true,
    });
    await click("Copy response");
    const failed = added();
    setSystemTime(new Date(Date.now() + 3_600_000));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_100));
    });
    setSystemTime();
    const expired = added();
    expect([
      empty,
      reading,
      refused,
      checked,
      warned,
      field,
      loaded,
      response,
      copied,
      failed,
      expired,
    ]).toMatchInlineSnapshot(`
      [
        [
          "LumenWipe",
          "Cosign a transaction",
          "Sign one step of a close that someone else started, from this device. This page checks the request itself, signs it with your key, and gives you a response to send back. It sends nothing to the network and keeps nothing.",
          "1. Account",
          "Network",
          "Mainnet",
          "Testnet",
          "Account to cosign for",
          "placeholder: G...",
          "Type the account address yourself. The request must be for this account.",
        ],
        [
          "Reading the account…",
        ],
        [
          "LumenWipe",
          "Cosign a transaction",
          "Sign one step of a close that someone else started, from this device. This page checks the request itself, signs it with your key, and gives you a response to send back. It sends nothing to the network and keeps nothing.",
          "1. Account",
          "Network",
          "Mainnet",
          "Testnet",
          "Account to cosign for",
          "placeholder: G...",
          "Type the account address yourself. The request must be for this account.",
          "2. Request",
          "Request file",
          "Or paste the request",
          "Paste the text the initiator sent you.",
          "Check request",
          "This cosign file is missing a field.",
        ],
        [
          "LumenWipe",
          "Cosign a transaction",
          "Sign one step of a close that someone else started, from this device. This page checks the request itself, signs it with your key, and gives you a response to send back. It sends nothing to the network and keeps nothing.",
          "1. Account",
          "Network",
          "Mainnet",
          "Testnet",
          "Account to cosign for",
          "placeholder: G...",
          "Type the account address yourself. The request must be for this account.",
          "2. Request",
          "Request file",
          "Or paste the request",
          "Paste the text the initiator sent you.",
          "Check request",
          "3. What you are signing",
          "Signers removed",
          "<cosigner>",
          "New thresholds",
          "Low 0, medium 1, high 1",
          "Network fee",
          "0.00002 XLM",
          "Time left",
          "<n> seconds",
          "Signing this gives the master key, <owner>, sole control of this account. After it, the master key holder alone decides where the funds go.",
          "<owner>",
          "Transaction hash characters",
          "The characters do not match. Do not sign. Check them with the initiator.",
          "Type the 16 characters the initiator reads to you.",
          "4. Sign",
          "aria-label: How to sign",
          "Wallet",
          "Secret key",
          "Connect wallet",
          "Mobile wallets, LOBSTR included, need WalletConnect, which is not set up on this deployment. Browser wallets still work.",
          "Sign this transaction",
        ],
        [
          "This page runs on a shared website. A wallet keeps your key out of the page; a secret key typed here is held by this page until you sign or leave. Use a wallet if you can.",
          "Use a secret key anyway",
        ],
        [
          "Secret key*",
          "*",
          "placeholder: S...",
          "aria-label: Show secret key",
          "Anyone who has this key controls the account. Your secret key never leaves your browser. It is held in memory only, never persisted, and cleared when you finish, leave, or click Forget key.",
        ],
        [
          "Secret key loaded for <cosigner>",
        ],
        [
          "5. Send the response back",
          "Save or copy the response and send it to the initiator. It holds only your signature. Anyone who holds enough signatures can submit this transaction until it expires.",
          "Save response file",
          "Copy response",
          "Done: forget this request",
        ],
        [
          "5. Send the response back",
          "Save or copy the response and send it to the initiator. It holds only your signature. Anyone who holds enough signatures can submit this transaction until it expires.",
          "Save response file",
          "Copy response",
          "Response copied.",
          "Done: forget this request",
        ],
        [
          "5. Send the response back",
          "Save or copy the response and send it to the initiator. It holds only your signature. Anyone who holds enough signatures can submit this transaction until it expires.",
          "Save response file",
          "Copy response",
          "Could not copy. Save the file instead.",
          "Done: forget this request",
        ],
        [
          "This request has expired",
          "5. Send the response back",
          "Save or copy the response and send it to the initiator. It holds only your signature. Anyone who holds enough signatures can submit this transaction until it expires.",
          "Save response file",
          "Copy response",
          "Could not copy. Save the file instead.",
          "Done: forget this request",
        ],
      ]
    `);
  });
});

type Reply = { status: number; body?: unknown };

function routes(table: Record<string, Reply>): void {
  globalThis.fetch = fakeFetch(async (url, init) => {
    const key = `${init?.method ?? "GET"} ${url.replace("/api/integrator/", "")}`;
    const reply = table[key] ?? { status: 500 };
    if (reply.status === 204) return new Response(null, { status: 204 });
    return Response.json(reply.body ?? {}, { status: reply.status });
  });
}

const RECORD = {
  id: "a".repeat(64),
  createdAt: "2026-01-15T12:00:00.000Z",
  revokedAt: null,
  rotatedFrom: null,
  label: null,
  networks: null,
  lastUsedAt: "2026-02-15T12:00:00.000Z",
  usage: { today: 3, last30Days: 40, rateLimitedLast30Days: 2 },
};

const unauthorized: Reply = {
  status: 401,
  body: { error: { code: "unauthorized", message: "You are not signed in." } },
};

function stubKit(
  walletId: string,
  address = OWNER.publicKey(),
  signMessage: () => Promise<unknown> = async () => {
    throw new Error("no");
  }
): void {
  const fake = {
    authModal: async () => ({ address }),
    getNetwork: async () => ({ networkPassphrase: Networks.TESTNET }),
    signMessage,
    signAuthEntry: async () => {
      throw new Error("no");
    },
    disconnect: async () => {},
  };
  spyOn(walletKitClient, "ensureWalletKitInitialized").mockImplementation(
    async () =>
      fake as unknown as Awaited<ReturnType<typeof walletKitClient.ensureWalletKitInitialized>>
  );
  spyOn(walletKitClient, "selectedWalletId").mockImplementation(() => walletId);
}

const PollarStub = (): ReactElement => <p>Pollar</p>;
const IN_HALF_AN_HOUR = new Date(Date.now() + 1_800_000).toISOString();
const CHALLENGE: Reply = { status: 200, body: { message: "lumenwipe sign-in nonce" } };

describe("the API keys page in English", () => {
  test("signed out, with and without the account sign-in", async () => {
    routes({ "GET auth/session": unauthorized });
    await show(<ApiKeysClient />);
    const page = copy();
    cleanup();
    await show(<ApiKeysPanel pollar={PollarStub} />);
    expect([page, copy()]).toMatchInlineSnapshot(`
      [
        [
          "Developers",
          "API keys",
          "Sign in with a Stellar wallet, create a key, and start calling the LumenWipe API or SDK right away. Your key is shown once when you create it, so store it somewhere safe. New here? Start with the SDK quickstart or the API reference.",
          "SDK quickstart",
          "API reference",
          "Sign in to manage your keys",
          "Your wallet signs a one-time message to prove it owns the address. It is not a transaction: it moves no funds and costs no fee.",
          "Sign in with a Stellar wallet",
          "Sign in with a contract account (C...)",
          "A smart wallet signs in with its own authorization logic: LumenWipe checks the signature by simulating the account's check on the network, so whoever that logic accepts can manage the keys the account owns.",
          "Contract account",
          "The C... address of your smart wallet.",
          "Network",
          "Mainnet",
          "Testnet",
          "Get the sign-in challenge",
          "Google, GitHub and email sign-in are not set up here. Sign in with a Stellar wallet above instead: Varial (formerly Freighter), xBull or Hana can sign the sign-in message.",
          "How keys work",
          "A wallet can hold up to 5 active keys. Revoke one to create another.",
          "Signing in lasts 30 minutes, then you sign in again. It only manages keys; it is not an API key.",
          "A contract account (C..., such as a passkey smart wallet) can own keys too. It signs a one-time authorization instead of a message, and its own code decides who may sign: anyone that code accepts can manage the account's keys.",
          "Each key has its own rate limit: 120 requests per 60 seconds by default.",
          "A new key is shown once. Keep it on your server and call the API from your backend, never from a browser app.",
          "Next: follow the SDK quickstart, or read the API reference and the SDK overview.",
          "SDK quickstart",
          "API reference",
          "SDK overview",
        ],
        [
          "Sign in to manage your keys",
          "Your wallet signs a one-time message to prove it owns the address. It is not a transaction: it moves no funds and costs no fee.",
          "Sign in with a Stellar wallet",
          "Sign in with a contract account (C...)",
          "A smart wallet signs in with its own authorization logic: LumenWipe checks the signature by simulating the account's check on the network, so whoever that logic accepts can manage the keys the account owns.",
          "Contract account",
          "The C... address of your smart wallet.",
          "Network",
          "Mainnet",
          "Testnet",
          "Get the sign-in challenge",
          "Pollar",
          "How keys work",
          "A wallet can hold up to 5 active keys. Revoke one to create another.",
          "Signing in lasts 30 minutes, then you sign in again. It only manages keys; it is not an API key.",
          "A contract account (C..., such as a passkey smart wallet) can own keys too. It signs a one-time authorization instead of a message, and its own code decides who may sign: anyone that code accepts can manage the account's keys.",
          "Each key has its own rate limit: 120 requests per 60 seconds by default.",
          "A new key is shown once. Keep it on your server and call the API from your backend, never from a browser app.",
          "Next: follow the SDK quickstart, or read the API reference and the SDK overview.",
          "SDK quickstart",
          "API reference",
          "SDK overview",
        ],
      ]
    `);
  });

  test("restoring a session, then loading its keys", async () => {
    const session = deferred<Response>();
    const keys = deferred<Response>();
    globalThis.fetch = fakeFetch(async (url) =>
      url.endsWith("auth/session") ? session.promise : keys.promise
    );
    await show(<ApiKeysPanel />);
    const restoring = copy();
    sessionUntil(IN_HALF_AN_HOUR);
    await act(async () => {
      session.resolve(Response.json({ address: OWNER.publicKey(), expiresAt: IN_HALF_AN_HOUR }));
    });
    const loading = copy();
    await act(async () => {
      keys.resolve(Response.json({ keys: [], usage: null }));
    });
    expect([restoring, loading, copy()]).toMatchInlineSnapshot(`
      [
        [
          "Checking for an existing session",
          "Checking for an existing session...",
          "How keys work",
          "A wallet can hold up to 5 active keys. Revoke one to create another.",
          "Signing in lasts 30 minutes, then you sign in again. It only manages keys; it is not an API key.",
          "A contract account (C..., such as a passkey smart wallet) can own keys too. It signs a one-time authorization instead of a message, and its own code decides who may sign: anyone that code accepts can manage the account's keys.",
          "Each key has its own rate limit: 120 requests per 60 seconds by default.",
          "A new key is shown once. Keep it on your server and call the API from your backend, never from a browser app.",
          "Next: follow the SDK quickstart, or read the API reference and the SDK overview.",
          "SDK quickstart",
          "API reference",
          "SDK overview",
        ],
        [
          "Signed in as <owner>",
          "Session ends at <time>",
          "<time>",
          "Sign out",
          "Loading your keys",
          "Loading your keys...",
          "How keys work",
          "A wallet can hold up to 5 active keys. Revoke one to create another.",
          "Signing in lasts 30 minutes, then you sign in again. It only manages keys; it is not an API key.",
          "A contract account (C..., such as a passkey smart wallet) can own keys too. It signs a one-time authorization instead of a message, and its own code decides who may sign: anyone that code accepts can manage the account's keys.",
          "Each key has its own rate limit: 120 requests per 60 seconds by default.",
          "A new key is shown once. Keep it on your server and call the API from your backend, never from a browser app.",
          "Next: follow the SDK quickstart, or read the API reference and the SDK overview.",
          "SDK quickstart",
          "API reference",
          "SDK overview",
        ],
        [
          "Signed in as <owner>",
          "Session ends at <time>",
          "<time>",
          "Sign out",
          "Your keys",
          "Create a key",
          "Label (optional)",
          "Up to 64 characters, so you can tell your keys apart.",
          "0/64",
          "Networks",
          "All networks",
          "Mainnet only",
          "Testnet only",
          "Scope is fixed when the key is created; rotating the key keeps it. A key limited to one network is refused on routes that take no network.",
          "Create key",
          "You have no active keys yet.",
          "How keys work",
          "A wallet can hold up to 5 active keys. Revoke one to create another.",
          "Signing in lasts 30 minutes, then you sign in again. It only manages keys; it is not an API key.",
          "A contract account (C..., such as a passkey smart wallet) can own keys too. It signs a one-time authorization instead of a message, and its own code decides who may sign: anyone that code accepts can manage the account's keys.",
          "Each key has its own rate limit: 120 requests per 60 seconds by default.",
          "A new key is shown once. Keep it on your server and call the API from your backend, never from a browser app.",
          "Next: follow the SDK quickstart, or read the API reference and the SDK overview.",
          "SDK quickstart",
          "API reference",
          "SDK overview",
        ],
      ]
    `);
  });

  test("a server without key management", async () => {
    routes({
      "GET auth/session": {
        status: 503,
        body: { error: { code: "integrator_api_not_configured", message: "Off." } },
      },
    });
    await show(<ApiKeysPanel />);
    expect(copy()).toMatchInlineSnapshot(`
      [
        "Key management is not available right now",
        "Sign-in and key management are switched off on this server, so no key can be created here at the moment. Try again in a few minutes. Meanwhile, read how authentication works in the API reference or start with the SDK overview.",
        "API reference",
        "SDK overview",
        "Sign in to manage your keys",
        "Your wallet signs a one-time message to prove it owns the address. It is not a transaction: it moves no funds and costs no fee.",
        "Sign in with a Stellar wallet",
        "Sign in with a contract account (C...)",
        "A smart wallet signs in with its own authorization logic: LumenWipe checks the signature by simulating the account's check on the network, so whoever that logic accepts can manage the keys the account owns.",
        "Contract account",
        "The C... address of your smart wallet.",
        "Network",
        "Mainnet",
        "Testnet",
        "Get the sign-in challenge",
        "Google, GitHub and email sign-in are not set up here. Sign in with a Stellar wallet above instead: Varial (formerly Freighter), xBull or Hana can sign the sign-in message.",
        "How keys work",
        "A wallet can hold up to 5 active keys. Revoke one to create another.",
        "Signing in lasts 30 minutes, then you sign in again. It only manages keys; it is not an API key.",
        "A contract account (C..., such as a passkey smart wallet) can own keys too. It signs a one-time authorization instead of a message, and its own code decides who may sign: anyone that code accepts can manage the account's keys.",
        "Each key has its own rate limit: 120 requests per 60 seconds by default.",
        "A new key is shown once. Keep it on your server and call the API from your backend, never from a browser app.",
        "Next: follow the SDK quickstart, or read the API reference and the SDK overview.",
        "SDK quickstart",
        "API reference",
        "SDK overview",
      ]
    `);
  });

  test("a wallet that cannot sign in, and a contract account it cannot sign for", async () => {
    routes({ "GET auth/session": unauthorized });
    stubKit("albedo");
    await show(<ApiKeysPanel pollar={PollarStub} />);
    await click("Sign in with a Stellar wallet");
    const unsupported = copy();
    cleanup();
    routes({
      "GET auth/session": unauthorized,
      "POST auth/contract/mainnet/challenge": unauthorized,
    });
    stubKit("freighter", CONTRACT);
    await show(<ApiKeysPanel pollar={PollarStub} />);
    await click("Sign in with a Stellar wallet");
    expect([unsupported, copy()]).toMatchInlineSnapshot(`
      [
        [
          "Sign in to manage your keys",
          "Your wallet signs a one-time message to prove it owns the address. It is not a transaction: it moves no funds and costs no fee.",
          "Sign in with a Stellar wallet",
          "Albedo cannot sign in here",
          "Signing in needs a signed message, and Albedo cannot sign one. Choose Varial (formerly Freighter), xBull or Hana instead, or WalletConnect with a phone wallet that signs messages. You can also continue with Google, GitHub or email below.",
          "Sign in with a contract account (C...)",
          "A smart wallet signs in with its own authorization logic: LumenWipe checks the signature by simulating the account's check on the network, so whoever that logic accepts can manage the keys the account owns.",
          "Contract account",
          "The C... address of your smart wallet.",
          "Network",
          "Mainnet",
          "Testnet",
          "Get the sign-in challenge",
          "Pollar",
          "How keys work",
          "A wallet can hold up to 5 active keys. Revoke one to create another.",
          "Signing in lasts 30 minutes, then you sign in again. It only manages keys; it is not an API key.",
          "A contract account (C..., such as a passkey smart wallet) can own keys too. It signs a one-time authorization instead of a message, and its own code decides who may sign: anyone that code accepts can manage the account's keys.",
          "Each key has its own rate limit: 120 requests per 60 seconds by default.",
          "A new key is shown once. Keep it on your server and call the API from your backend, never from a browser app.",
          "Next: follow the SDK quickstart, or read the API reference and the SDK overview.",
          "SDK quickstart",
          "API reference",
          "SDK overview",
        ],
        [
          "Sign in to manage your keys",
          "Your wallet signs a one-time message to prove it owns the address. It is not a transaction: it moves no funds and costs no fee.",
          "Sign in with a Stellar wallet",
          "Sign the contract account's challenge by hand",
          "This account is a contract account (its address starts with C, as passkey smart wallets do), and the wallet could not sign its sign-in here. Get the challenge below, sign it with what controls the account, and paste it back. You can also sign in with a regular account (its address starts with G) from Varial (formerly Freighter), xBull or Hana, or continue with Google, GitHub or email. The key it owns works for every account you analyze or close, not only its own.",
          "Sign in with a contract account (C...)",
          "A smart wallet signs in with its own authorization logic: LumenWipe checks the signature by simulating the account's check on the network, so whoever that logic accepts can manage the keys the account owns.",
          "Contract account",
          "The C... address of your smart wallet.",
          "Network",
          "Mainnet",
          "Testnet",
          "Get the sign-in challenge",
          "Pollar",
          "How keys work",
          "A wallet can hold up to 5 active keys. Revoke one to create another.",
          "Signing in lasts 30 minutes, then you sign in again. It only manages keys; it is not an API key.",
          "A contract account (C..., such as a passkey smart wallet) can own keys too. It signs a one-time authorization instead of a message, and its own code decides who may sign: anyone that code accepts can manage the account's keys.",
          "Each key has its own rate limit: 120 requests per 60 seconds by default.",
          "A new key is shown once. Keep it on your server and call the API from your backend, never from a browser app.",
          "Next: follow the SDK quickstart, or read the API reference and the SDK overview.",
          "SDK quickstart",
          "API reference",
          "SDK overview",
        ],
      ]
    `);
  });

  test("waiting for the wallet, and each signature it is refused for", async () => {
    routes({ "GET auth/session": unauthorized, "POST auth/challenge": CHALLENGE });
    const signed = deferred<unknown>();
    stubKit(VARIAL_ID, OWNER.publicKey(), () => signed.promise);
    await show(<ApiKeysPanel />);
    await click("Sign in with a Stellar wallet");
    await act(async () => {});
    const waiting = copy().filter((line) => line.includes("wallet"));
    await act(async () => {
      signed.resolve({ signedMessage: "AAAA", signerAddress: COSIGNER.publicKey() });
    });
    const mismatch = copy()[0];
    stubKit(VARIAL_ID, OWNER.publicKey(), async () => ({
      signedMessage: "AAAA",
      signerAddress: OWNER.publicKey(),
    }));
    await click("Sign in with a Stellar wallet");
    await act(async () => {});
    const bad = copy()[0];
    routes({
      "GET auth/session": unauthorized,
      "POST auth/challenge": CHALLENGE,
      "POST auth/session": sessionUntil(IN_HALF_AN_HOUR),
      "GET keys": { status: 200, body: { keys: [], usage: null } },
    });
    stubKit(VARIAL_ID, OWNER.publicKey(), async () => ({
      signedMessage: Buffer.from(OWNER.signMessage("lumenwipe sign-in nonce")).toString("base64"),
      signerAddress: OWNER.publicKey(),
    }));
    await click("Sign in with a Stellar wallet");
    await act(async () => {});
    expect([waiting, mismatch, bad, copy().slice(0, 3)]).toMatchInlineSnapshot(`
      [
        [
          "Your wallet signs a one-time message to prove it owns the address. It is not a transaction: it moves no funds and costs no fee.",
          "Waiting for your wallet...",
          "A smart wallet signs in with its own authorization logic: LumenWipe checks the signature by simulating the account's check on the network, so whoever that logic accepts can manage the keys the account owns.",
          "The C... address of your smart wallet.",
          "Google, GitHub and email sign-in are not set up here. Sign in with a Stellar wallet above instead: Varial (formerly Freighter), xBull or Hana can sign the sign-in message.",
          "A wallet can hold up to 5 active keys. Revoke one to create another.",
          "A contract account (C..., such as a passkey smart wallet) can own keys too. It signs a one-time authorization instead of a message, and its own code decides who may sign: anyone that code accepts can manage the account's keys.",
        ],
        "Your wallet signed with a different account than the one it connected. Switch to that account in the wallet and try again.",
        "We could not verify your wallet's signature. Please try again.",
        [
          "Signed in.",
          "Signed in as <owner>",
          "Session ends at <time>",
        ],
      ]
    `);
  });

  test("verifying an account Google, GitHub or email signed in", async () => {
    routes({ "GET auth/session": unauthorized, "POST auth/challenge": CHALLENGE });
    const Slot = ({ onAccount }: PollarSignInProps): ReactElement => (
      <button
        type="button"
        onClick={() =>
          onAccount({
            address: OWNER.publicKey(),
            smart: false,
            sign: () => new Promise(() => {}),
            signContractChallenge: () => new Promise(() => {}),
          })
        }
      >
        Pollar
      </button>
    );
    await show(<ApiKeysPanel pollar={Slot} />);
    await click("Pollar");
    await act(async () => {});
    expect(copy().filter((line) => line.includes("Verifying"))).toMatchInlineSnapshot(`
      [
        "Verifying your account",
        "Verifying your account...",
      ]
    `);
  });

  test("signed in, with keys, a revealed key and a key being managed", async () => {
    routes({
      "GET auth/session": sessionUntil(IN_HALF_AN_HOUR),
      "GET keys": {
        status: 200,
        body: {
          keys: [RECORD, { ...RECORD, id: "b".repeat(64), revokedAt: "2026-01-16T12:00:00.000Z" }],
          usage: { today: 1, last30Days: 2 },
        },
      },
      "POST keys": { status: 200, body: { key: "lw_test_placeholder", record: RECORD } },
      "DELETE auth/session": { status: 204 },
    });
    await show(<ApiKeysPanel />);
    await act(async () => {});
    await click("Create key");
    await click(/^Manage/);
    const signedIn = copy();
    await click("Sign out");
    expect([signedIn, copy()]).toMatchInlineSnapshot(`
      [
        [
          "Copy your key now. You will not be able to see it again.",
          "lw_test_placeholder",
          "aria-label: Copy API key",
          "I have saved it",
          "Signed in as <owner>",
          "Session ends at <time>",
          "<time>",
          "Sign out",
          "Your keys",
          "1 requests today · 2 in the last 30 days",
          "Create a key",
          "Label (optional)",
          "Up to 64 characters, so you can tell your keys apart.",
          "0/64",
          "Networks",
          "All networks",
          "Mainnet only",
          "Testnet only",
          "Scope is fixed when the key is created; rotating the key keeps it. A key limited to one network is refused on routes that take no network.",
          "Create key",
          "Last used is updated within a minute of a request.",
          "Untitled key",
          "All networks",
          "Created <created> · Last used <used>",
          "<used>",
          "3 today · 40 in 30 days · 2 rate-limited",
          "Revoke or rotate this key?",
          "Rotate",
          "Revoke",
          "Cancel",
          "1 revoked or rotated",
          "How keys work",
          "A wallet can hold up to 5 active keys. Revoke one to create another.",
          "Signing in lasts 30 minutes, then you sign in again. It only manages keys; it is not an API key.",
          "A contract account (C..., such as a passkey smart wallet) can own keys too. It signs a one-time authorization instead of a message, and its own code decides who may sign: anyone that code accepts can manage the account's keys.",
          "Each key has its own rate limit: 120 requests per 60 seconds by default.",
          "A new key is shown once. Keep it on your server and call the API from your backend, never from a browser app.",
          "Next: follow the SDK quickstart, or read the API reference and the SDK overview.",
          "SDK quickstart",
          "API reference",
          "SDK overview",
        ],
        [
          "You signed out.",
          "Copy your key now. You will not be able to see it again.",
          "lw_test_placeholder",
          "aria-label: Copy API key",
          "I have saved it",
          "Sign in to manage your keys",
          "Your wallet signs a one-time message to prove it owns the address. It is not a transaction: it moves no funds and costs no fee.",
          "Sign in with a Stellar wallet",
          "Sign in with a contract account (C...)",
          "A smart wallet signs in with its own authorization logic: LumenWipe checks the signature by simulating the account's check on the network, so whoever that logic accepts can manage the keys the account owns.",
          "Contract account",
          "The C... address of your smart wallet.",
          "Network",
          "Mainnet",
          "Testnet",
          "Get the sign-in challenge",
          "Google, GitHub and email sign-in are not set up here. Sign in with a Stellar wallet above instead: Varial (formerly Freighter), xBull or Hana can sign the sign-in message.",
          "How keys work",
          "A wallet can hold up to 5 active keys. Revoke one to create another.",
          "Signing in lasts 30 minutes, then you sign in again. It only manages keys; it is not an API key.",
          "A contract account (C..., such as a passkey smart wallet) can own keys too. It signs a one-time authorization instead of a message, and its own code decides who may sign: anyone that code accepts can manage the account's keys.",
          "Each key has its own rate limit: 120 requests per 60 seconds by default.",
          "A new key is shown once. Keep it on your server and call the API from your backend, never from a browser app.",
          "Next: follow the SDK quickstart, or read the API reference and the SDK overview.",
          "SDK quickstart",
          "API reference",
          "SDK overview",
        ],
      ]
    `);
  });

  test("each key the API refuses to create, and a session that ended", async () => {
    const refusals = ["invalid_label", "invalid_networks", "key_limit_reached"];
    let refusal = 0;
    globalThis.fetch = fakeFetch(async (url, init) => {
      if (url.endsWith("auth/session")) {
        return Response.json({ address: OWNER.publicKey(), expiresAt: IN_HALF_AN_HOUR });
      }
      if (init?.method === "POST") {
        const code = refusals[refusal++];
        return code
          ? Response.json({ error: { code, message: "Refused." } }, { status: 400 })
          : Response.json(unauthorized.body, { status: 401 });
      }
      return Response.json({ keys: [], usage: null });
    });
    sessionUntil(IN_HALF_AN_HOUR);
    await show(<ApiKeysPanel />);
    await act(async () => {});
    const before = copy();
    const shown: string[][] = [];
    for (let i = 0; i <= refusals.length; i++) {
      await click("Create key");
      shown.push(copy().filter((line) => !before.includes(line)));
    }
    expect(shown).toMatchInlineSnapshot(`
      [
        [
          "Use up to 64 printable characters.",
        ],
        [
          "Choose all networks, mainnet only or testnet only.",
        ],
        [
          "You already have 5 active keys. Revoke one to create another.",
        ],
        [
          "Your session ended. Sign in again to manage your keys.",
          "Sign in to manage your keys",
          "Your wallet signs a one-time message to prove it owns the address. It is not a transaction: it moves no funds and costs no fee.",
          "Sign in with a Stellar wallet",
          "Sign in with a contract account (C...)",
          "A smart wallet signs in with its own authorization logic: LumenWipe checks the signature by simulating the account's check on the network, so whoever that logic accepts can manage the keys the account owns.",
          "Contract account",
          "The C... address of your smart wallet.",
          "Network",
          "Mainnet",
          "Testnet",
          "Get the sign-in challenge",
          "Google, GitHub and email sign-in are not set up here. Sign in with a Stellar wallet above instead: Varial (formerly Freighter), xBull or Hana can sign the sign-in message.",
        ],
      ]
    `);
  });
});

describe("the key form and row in English", () => {
  test("the form empty, at its limit, and refusing a label", async () => {
    await show(
      <CreateKeyForm busy={false} loading={false} atLimit maxKeys={5} onCreate={async () => null} />
    );
    const atLimit = copy();
    cleanup();
    let outcome: Awaited<ReturnType<Parameters<typeof CreateKeyForm>[0]["onCreate"]>> = null;
    await show(
      <CreateKeyForm
        busy={false}
        loading={false}
        atLimit={false}
        maxKeys={5}
        onCreate={async () => outcome}
      />
    );
    await type(/Label/, "x".repeat(64));
    const full = copy();
    await type(/Label/, "x".repeat(65));
    await click("Create key");
    const long = copy();
    await type(/Label/, "ok");
    outcome = { field: "networks", message: "Choose all networks, mainnet only or testnet only." };
    await click("Create key");
    const networks = copy();
    outcome = {
      field: "form",
      message: "You already have 5 active keys. Revoke one to create another.",
    };
    await click("Create key");
    expect([atLimit, full, long, networks, copy()]).toMatchInlineSnapshot(`
      [
        [
          "Create a key",
          "Label (optional)",
          "Up to 64 characters, so you can tell your keys apart.",
          "0/64",
          "Networks",
          "All networks",
          "Mainnet only",
          "Testnet only",
          "Scope is fixed when the key is created; rotating the key keeps it. A key limited to one network is refused on routes that take no network.",
          "You have 5 active keys, the most a wallet can hold. Revoke or rotate one under Manage to create another.",
          "Create key",
        ],
        [
          "Create a key",
          "Label (optional)",
          "Up to 64 characters, so you can tell your keys apart.",
          "64/64",
          "The label is at the 64-character limit.",
          "Networks",
          "All networks",
          "Mainnet only",
          "Testnet only",
          "Scope is fixed when the key is created; rotating the key keeps it. A key limited to one network is refused on routes that take no network.",
          "Create key",
        ],
        [
          "Create a key",
          "Label (optional)",
          "Use up to 64 printable characters.",
          "Up to 64 characters, so you can tell your keys apart.",
          "65/64",
          "The label is over the 64-character limit.",
          "Networks",
          "All networks",
          "Mainnet only",
          "Testnet only",
          "Scope is fixed when the key is created; rotating the key keeps it. A key limited to one network is refused on routes that take no network.",
          "Create key",
        ],
        [
          "Create a key",
          "Label (optional)",
          "Up to 64 characters, so you can tell your keys apart.",
          "2/64",
          "Networks",
          "All networks",
          "Mainnet only",
          "Testnet only",
          "Choose all networks, mainnet only or testnet only.",
          "Scope is fixed when the key is created; rotating the key keeps it. A key limited to one network is refused on routes that take no network.",
          "Create key",
        ],
        [
          "Create a key",
          "Label (optional)",
          "Up to 64 characters, so you can tell your keys apart.",
          "2/64",
          "Networks",
          "All networks",
          "Mainnet only",
          "Testnet only",
          "Scope is fixed when the key is created; rotating the key keeps it. A key limited to one network is refused on routes that take no network.",
          "You already have 5 active keys. Revoke one to create another.",
          "Create key",
        ],
      ]
    `);
  });

  test("a row for each scope, unused and labelled", async () => {
    const row = (fields: Record<string, unknown>, confirming = false) => (
      <ul>
        <KeyRow
          record={{ ...RECORD, ...fields }}
          busy={false}
          confirming={confirming}
          onAskConfirm={() => {}}
          onCancel={() => {}}
          onRotate={() => {}}
          onRevoke={() => {}}
        />
      </ul>
    );
    await show(
      <>
        {row({ networks: ["mainnet"], label: "CI" })}
        {row({ networks: ["testnet"], lastUsedAt: null, usage: null })}
        {row({}, true)}
      </>
    );
    expect(copy()).toMatchInlineSnapshot(`
      [
        "CI",
        "Mainnet only",
        "Created <created> · Last used <used>",
        "<used>",
        "3 today · 40 in 30 days · 2 rate-limited",
        "Manage",
        "aria-label: Manage CI, created <created> (aaaaaaaa)",
        "Untitled key",
        "Testnet only",
        "Created <created> · Never used",
        "Usage unavailable",
        "Manage",
        "aria-label: Manage Untitled key, created <created> (aaaaaaaa)",
        "Untitled key",
        "All networks",
        "Created <created> · Last used <used>",
        "<used>",
        "3 today · 40 in 30 days · 2 rate-limited",
        "Revoke or rotate this key?",
        "Rotate",
        "Revoke",
        "Cancel",
      ]
    `);
  });
});

function unsignedEntry(address: string): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(address).toScAddress(),
        nonce: BigInt(7),
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      })
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(TOKEN).toScAddress(),
          functionName: "web_auth_verify",
          args: [xdr.ScVal.scvString("nonce")],
        })
      ),
      subInvocations: [],
    }),
  });
}

function challengeBody() {
  return {
    authorizationEntries: xdr.encodeArray(
      xdr.SorobanAuthorizationEntry,
      [unsignedEntry(CONTRACT), unsignedEntry(ACCOUNT)],
      "base64"
    ),
    networkPassphrase: Networks.TESTNET,
    validUntilLedger: 1_070,
    expiresAt: "2026-01-15T12:30:00.000Z",
  };
}

describe("contract-account sign-in in English", () => {
  test("the address, the challenge and each refusal", async () => {
    const signIn = deferred<void>();
    routes({
      "POST auth/contract/mainnet/challenge": {
        status: 503,
        body: { error: { code: "contract_sign_in_unavailable", message: "Unavailable." } },
      },
    });
    await show(<ContractSignIn disabled={false} onSignIn={() => signIn.promise} />);
    const empty = copy();
    await type("Contract account", "nope");
    await click("Get the sign-in challenge");
    const address = copy();
    await type("Contract account", CONTRACT);
    await click("Get the sign-in challenge");
    const unavailable = copy();
    const pending = deferred<Response>();
    globalThis.fetch = fakeFetch(async () => pending.promise);
    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: "Testnet" }));
    });
    await click("Get the sign-in challenge");
    const getting = copy().filter((line) => !unavailable.includes(line));
    await act(async () => {
      pending.resolve(Response.json(challengeBody()));
    });
    const entry = (lines: string[]) =>
      lines.map((line) => line.replace(/^[A-Za-z0-9+/=]{40,}$/, "<entry>"));
    const challenge = entry(copy());
    await type("Signed entry", "AAAA");
    await click("Sign in");
    const mismatch = entry(copy()).filter((line) => !challenge.includes(line));
    await type("Signed entry", unsignedEntry(CONTRACT).toXDR("base64"));
    await click("Sign in");
    const checking = entry(copy()).filter((line) => !challenge.includes(line));
    await act(async () => {
      signIn.reject(new Error("refused"));
    });
    const other = entry(copy()).filter((line) => !challenge.includes(line));
    expect([empty, address, unavailable, getting, challenge, mismatch, checking, other])
      .toMatchInlineSnapshot(`
      [
        [
          "Contract account",
          "The C... address of your smart wallet.",
          "Network",
          "Mainnet",
          "Testnet",
          "Get the sign-in challenge",
        ],
        [
          "Contract account",
          "Enter a contract account address. It starts with C.",
          "The C... address of your smart wallet.",
          "Network",
          "Mainnet",
          "Testnet",
          "Get the sign-in challenge",
        ],
        [
          "Contract account",
          "Contract-account sign-in is not available on this network yet. Sign in with a regular account (its address starts with G) instead.",
          "The C... address of your smart wallet.",
          "Network",
          "Mainnet",
          "Testnet",
          "Get the sign-in challenge",
        ],
        [
          "Getting the challenge...",
        ],
        [
          "Sign this authorization entry for CABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGCK3 with what controls the account, on testnet, valid until ledger 1070 at the latest. It authorizes only the sign-in check: it moves no funds and costs no fee.",
          "<entry>",
          "aria-label: Copy authorization entry",
          "Signed entry",
          "Paste the signed entry, or the whole signed list, as base64 XDR.",
          "Sign in",
          "Start over",
        ],
        [
          "That is not this challenge's entry signed for this account. Paste the signed entry, or the whole signed list.",
        ],
        [
          "Checking the signature...",
        ],
        [
          "Something went wrong. Please try again.",
        ],
      ]
    `);
  });
});

function fakeEmailClient() {
  const listeners = new Set<(state: AuthState) => void>();
  return {
    login: () => undefined,
    verifyEmailCode: () => undefined,
    cancelLogin: () => undefined,
    onAuthStateChange(cb: (next: AuthState) => void) {
      listeners.add(cb);
      cb({ step: "idle" });
      return () => listeners.delete(cb);
    },
    emit(next: AuthState) {
      act(() => {
        for (const cb of [...listeners]) cb(next);
      });
    },
  };
}

describe("email sign-in in English", () => {
  test("the email, the code and each refusal", async () => {
    const client = fakeEmailClient();
    await show(<EmailSignIn client={client as unknown as EmailCodeClient} disabled={false} />);
    const email = copy();
    await type("Email", "owner@example.test");
    await click("Continue with email");
    client.emit({
      step: "error",
      previousStep: "sending_email",
      message: "x",
      errorCode: "EMAIL_SEND_FAILED",
    } as AuthState);
    const send = copy();
    await click("Continue with email");
    client.emit({
      step: "error",
      previousStep: "sending_email",
      message: "x",
      errorCode: "EMAIL_CODE_INVALID",
    } as AuthState);
    const other = copy();
    await click("Continue with email");
    client.emit({ step: "sending_email", email: "owner@example.test" } as AuthState);
    const sending = copy();
    jest.useFakeTimers();
    client.emit({
      step: "entering_code",
      clientSessionId: "s",
      email: "owner@example.test",
    } as AuthState);
    const code = copy();
    const refusals = (
      ["EMAIL_CODE_INVALID", "EMAIL_CODE_EXPIRED", "EMAIL_VERIFY_FAILED"] as const
    ).map((errorCode) => {
      client.emit({
        step: "error",
        previousStep: "verifying_email_code",
        message: "x",
        errorCode,
      } as AuthState);
      return copy().filter((line) => !code.includes(line));
    });
    for (let second = 0; second < 30; second++) {
      await act(async () => {
        jest.advanceTimersByTime(1_000);
      });
    }
    jest.useRealTimers();
    const resend = copy().filter((line) => line.startsWith("Send"));
    client.emit({ step: "verifying_email_code" } as AuthState);
    const verifying = copy().filter((line) => !code.includes(line));
    expect([email, send, other, sending, code, refusals, resend, verifying]).toMatchInlineSnapshot(`
      [
        [
          "Email",
          "We email you a one-time code. No password needed.",
          "Continue with email",
        ],
        [
          "Email",
          "We could not send a code. Check the address and try again in a minute.",
          "We email you a one-time code. No password needed.",
          "Continue with email",
        ],
        [
          "Email",
          "Email sign-in did not finish. Try again, or sign in with a Stellar wallet above.",
          "We email you a one-time code. No password needed.",
          "Continue with email",
        ],
        [
          "Email",
          "We email you a one-time code. No password needed.",
          "Sending the code...",
        ],
        [
          "Code",
          "Enter the 6-digit code we sent to owner@example.test. Only the newest code works.",
          "Verify code",
          "Send a new code in 30s",
          "Use a different email",
        ],
        [
          [
            "That code did not work. Check it, or send a new code.",
          ],
          [
            "That code expired. Send a new code.",
          ],
          [
            "We could not check the code. Try again.",
          ],
        ],
        [
          "Send a new code",
        ],
        [
          "We could not check the code. Try again.",
          "Checking the code...",
          "Send a new code",
        ],
      ]
    `);
  });
});

describe("Google, GitHub and email sign-in in English", () => {
  const props: PollarSignInProps = {
    signedIn: false,
    disabled: false,
    onAccount: () => undefined,
    onLogoutChange: () => undefined,
  };

  test("the option before it loads, and when it fails to", async () => {
    await show(
      <PollarOption
        {...props}
        load={async () => {
          throw new Error("offline");
        }}
      />
    );
    const option = copy();
    await click("Continue with Google, GitHub or email");
    await act(async () => {});
    expect([option, copy()]).toMatchInlineSnapshot(`
      [
        [
          "Or continue with an account",
          "Continue with Google, GitHub or email",
        ],
        [
          "Or continue with an account",
          "Continue with Google, GitHub or email",
          "Google, GitHub and email sign-in could not load. Check your connection and try again.",
        ],
      ]
    `);
  });

  test("the sign-in card in each of its states", async () => {
    const context = (fields: Record<string, unknown>) => {
      const value = {
        isAuthenticated: false,
        wallet: null,
        login: () => undefined,
        logout: () => undefined,
        getClient: () => fakeEmailClient(),
        configStatus: "ready",
        styles: {},
        ...fields,
      } as unknown as ReturnType<typeof pollarReact.usePollar>;
      spyOn(pollarReact, "usePollar").mockImplementation(() => value);
    };
    spyOn(pollarReact, "PollarProvider").mockImplementation(
      (({ children }: { children: ReactElement }) =>
        children) as unknown as typeof pollarReact.PollarProvider
    );
    const states = [
      {},
      { configStatus: "error" },
      { isAuthenticated: true, wallet: { address: OWNER.publicKey(), custody: "managed" } },
    ];
    const shown: string[][] = [];
    for (const fields of states) {
      context(fields);
      await show(<PollarSignIn {...props} />);
      shown.push(copy());
      cleanup();
    }
    expect(shown).toMatchInlineSnapshot(`
      [
        [
          "Or continue with an account",
          "Continue with Google",
          "Continue with GitHub",
        ],
        [
          "Or continue with an account",
          "Continue with Google",
          "Continue with GitHub",
          "Account sign-in is not available right now. Sign in with a Stellar wallet above instead.",
        ],
        [
          "Or continue with an account",
          "Verify the account I signed in with",
          "Use another account",
        ],
      ]
    `);
  });
});
