import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Address, Keypair, Networks, StrKey, authorizeEntry, xdr } from "@stellar/stellar-sdk";
import { ALBEDO_ID } from "@creit-tech/stellar-wallets-kit/modules/albedo";
import { VARIAL_ID } from "@creit-tech/stellar-wallets-kit/modules/varial";
import * as walletKitClient from "@/lib/wallet-kit/client";
import ApiKeysPanel, { MAX_ACTIVE_KEYS } from "@/components/api-keys/ApiKeysPanel";
import { API_KEYS } from "@/lib/i18n/messages/app/api-keys";
import type { PollarAccount, PollarSignInProps } from "@/components/api-keys/PollarSignIn";
import { fakeFetch } from "./fixtures/fetch";
import { expectFocused } from "./fixtures/focus";

const owner = Keypair.random();
const CONTRACT = "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA";
const NEW_KEY = "lw_test_placeholder_not_a_real_key";
const RECORD = {
  id: "a".repeat(64),
  createdAt: "2026-01-01T00:00:00.000Z",
  revokedAt: null,
  rotatedFrom: null,
  label: null,
  networks: null,
  lastUsedAt: null,
  usage: { today: 3, last30Days: 40, rateLimitedLast30Days: 2 },
};

function entry(n: number, fields: Record<string, unknown> = {}) {
  return { ...RECORD, id: String(n).repeat(64), ...fields };
}

type Reply = { status: number; body?: unknown };
let routes: Record<string, Reply | (() => Reply)>;
let requests: string[];
let bodies: Record<string, unknown[]>;

const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

const WEB_AUTH = StrKey.encodeContract(Buffer.alloc(32, 9));
const SERVER = Keypair.random();
const VALID_UNTIL = 1_070;

function webAuthInvocation(): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(WEB_AUTH).toScAddress(),
        functionName: "web_auth_verify",
        args: [xdr.ScVal.scvString("nonce")],
      })
    ),
    subInvocations: [],
  });
}

function unsigned(address: string): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(address).toScAddress(),
        nonce: BigInt(7),
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      })
    ),
    rootInvocation: webAuthInvocation(),
  });
}

const clientEntryXdr = () => unsigned(CONTRACT).toXdr("base64");
const serverEntry = () => unsigned(SERVER.publicKey());

function challengeBody(network: "mainnet" | "testnet") {
  return {
    authorizationEntries: xdr.encodeArray(
      xdr.SorobanAuthorizationEntry,
      [unsigned(CONTRACT), serverEntry()],
      "base64"
    ),
    networkPassphrase: network === "mainnet" ? Networks.PUBLIC : Networks.TESTNET,
    validUntilLedger: VALID_UNTIL,
    expiresAt: inMinutes(5),
  };
}

async function signedClientEntry(passphrase: string): Promise<string> {
  return (await authorizeEntry(unsigned(CONTRACT), owner, VALID_UNTIL, passphrase)).toXdr("base64");
}

function hashOf(preimageXdr: string): Uint8Array {
  return new Uint8Array(createHash("sha256").update(Buffer.from(preimageXdr, "base64")).digest());
}

function signatureOf(entries: string, address: string): string | undefined {
  const entry = xdr
    .decodeArray(xdr.SorobanAuthorizationEntry, entries, "base64")
    .find(
      (e) =>
        e.credentials.type === "sorobanCredentialsAddress" &&
        Address.fromScAddress(e.credentials.address.address).toString() === address
    );
  return entry?.credentials.type === "sorobanCredentialsAddress"
    ? entry.credentials.address.signature.type
    : undefined;
}

function signedIn(expiresAt = inMinutes(30)): Record<string, Reply> {
  return {
    "GET auth/session": { status: 200, body: { address: owner.publicKey(), expiresAt } },
    "GET keys": { status: 200, body: { keys: [RECORD], usage: { today: 1, last30Days: 2 } } },
    "POST keys": { status: 200, body: { key: NEW_KEY, record: RECORD } },
    "DELETE auth/session": { status: 204 },
  };
}

function contractRoutes(network: "mainnet" | "testnet" = "mainnet"): Record<string, Reply> {
  const session = signedIn();
  return {
    "GET auth/session": unauthorized,
    [`POST auth/contract/${network}/challenge`]: { status: 200, body: challengeBody(network) },
    [`POST auth/contract/${network}/session`]: {
      status: 200,
      body: { address: CONTRACT, expiresAt: inMinutes(30) },
    },
    "GET keys": session["GET keys"],
  };
}

const unauthorized: Reply = {
  status: 401,
  body: { error: { code: "unauthorized", message: "You are not signed in." } },
};

const realFetch = globalThis.fetch;

let kit: {
  address: string;
  walletId: string;
  signMessage: ReturnType<typeof mock>;
  signAuthEntry: ReturnType<typeof mock>;
  disconnect: ReturnType<typeof mock>;
};

beforeEach(() => {
  requests = [];
  bodies = {};
  routes = {};
  globalThis.fetch = fakeFetch(async (url, init) => {
    const key = `${init?.method ?? "GET"} ${url.replace("/api/integrator/", "")}`;
    requests.push(key);
    if (typeof init?.body === "string") (bodies[key] ??= []).push(JSON.parse(init.body));
    const route = routes[key];
    const reply = typeof route === "function" ? route() : (route ?? { status: 500 });
    if (reply.status === 204) return new Response(null, { status: 204 });
    return Response.json(reply.body ?? {}, { status: reply.status });
  });

  kit = {
    address: owner.publicKey(),
    walletId: VARIAL_ID,
    signMessage: mock(async (message: string) => ({
      signedMessage: Buffer.from(owner.signMessage(message)).toString("base64"),
      signerAddress: owner.publicKey(),
    })),
    signAuthEntry: mock(async () => {
      throw new Error("This wallet cannot sign an authorization entry.");
    }),
    disconnect: mock(async () => {}),
  };
  const fake = {
    authModal: async () => ({ address: kit.address }),
    getNetwork: async () => ({ networkPassphrase: "Test SDF Network ; September 2015" }),
    signMessage: (...args: unknown[]) => kit.signMessage(...args),
    signAuthEntry: (...args: unknown[]) => kit.signAuthEntry(...args),
    disconnect: () => kit.disconnect(),
  };
  spyOn(walletKitClient, "ensureWalletKitInitialized").mockImplementation(
    async () =>
      fake as unknown as Awaited<ReturnType<typeof walletKitClient.ensureWalletKitInitialized>>
  );
  spyOn(walletKitClient, "selectedWalletId").mockImplementation(() => kit.walletId);
});

afterEach(() => {
  globalThis.fetch = realFetch;
  mock.restore();
});

const signInButton = () => screen.findByRole("button", { name: "Sign in with a Stellar wallet" });
const status = () => screen.getAllByRole("status").find((n) => n.tagName === "P")!;

describe("the API keys panel", () => {
  test("restores a session from the cookie and focuses a revealed key", async () => {
    routes = signedIn();
    render(<ApiKeysPanel />);
    expect(await screen.findByText(`Signed in as ${owner.publicKey()}`)).toBeTruthy();
    expect(await screen.findByText("Untitled key")).toBeTruthy();
    expect(screen.getByText(/Session ends at/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Create key" }));
    const heading = await screen.findByRole("heading", { name: /Copy your key now/ });
    await expectFocused(heading, "revealed key");
    expect(screen.getByText(NEW_KEY)).toBeTruthy();
  });

  test("signing out ends the session, keeps a revealed key and returns focus to sign-in", async () => {
    routes = signedIn();
    render(<ApiKeysPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Create key" }));
    await screen.findByText(NEW_KEY);

    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await expectFocused(await signInButton(), "sign in after sign out");
    expect(requests).toContain("DELETE auth/session");
    expect(status().textContent).toBe(API_KEYS.en.panel.announce.signedOut);
    expect(screen.getByText(NEW_KEY)).toBeTruthy();
  });

  test("signing out after a wallet sign-in keeps the wallet connected", async () => {
    const session = signedIn();
    routes = {
      "GET auth/session": unauthorized,
      "POST auth/challenge": { status: 200, body: { message: "challenge text" } },
      "POST auth/session": session["GET auth/session"],
      "GET keys": session["GET keys"],
      "DELETE auth/session": { status: 204 },
    };
    render(<ApiKeysPanel />);
    fireEvent.click(await signInButton());
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    await expectFocused(await signInButton(), "sign in after sign out");
    expect(requests).toContain("DELETE auth/session");
    expect(kit.disconnect).not.toHaveBeenCalled();
  });

  test("signing out of a restored session keeps the wallet connected", async () => {
    routes = signedIn();
    render(<ApiKeysPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    await expectFocused(await signInButton(), "sign in after sign out");
    expect(kit.disconnect).not.toHaveBeenCalled();
  });

  test("a 401 from the API returns to signed-out and says why", async () => {
    routes = { ...signedIn(), "POST keys": unauthorized };
    render(<ApiKeysPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Create key" }));
    await expectFocused(await signInButton(), "sign in after 401");
    expect(status().textContent).toBe(API_KEYS.en.panel.announce.sessionEnded);
  });

  test("the session's end returns to signed-out", async () => {
    routes = signedIn(new Date(Date.now() + 150).toISOString());
    render(<ApiKeysPanel />);
    await screen.findByText(`Signed in as ${owner.publicKey()}`);
    await expectFocused(await signInButton(), "sign in after expiry", 2_000);
    expect(status().textContent).toBe(API_KEYS.en.panel.announce.sessionEnded);
  });

  test("names the wallet as the next step when Google, GitHub and email are not set up", async () => {
    routes = { "GET auth/session": unauthorized };
    render(<ApiKeysPanel />);
    await signInButton();
    expect(screen.getByText(/Google, GitHub and email sign-in are not set up here/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "SDK quickstart" })).toBeTruthy();
  });

  test("explains a server without key management, with links", async () => {
    routes = {
      "GET auth/session": {
        status: 503,
        body: { error: { code: "integrator_api_not_configured", message: "Off." } },
      },
    };
    render(<ApiKeysPanel />);
    const callout = await screen.findByRole("alert");
    expect(callout.textContent).toContain("Key management is not available right now");
    expect(callout.querySelector('a[href*="api-reference/introduction"]')).toBeTruthy();
    expect(callout.querySelector('a[href*="sdk/overview"]')).toBeTruthy();
  });

  test("signs in with a wallet, never handling a token", async () => {
    const session = signedIn();
    routes = {
      "GET auth/session": unauthorized,
      "POST auth/challenge": { status: 200, body: { message: "challenge text" } },
      "POST auth/session": session["GET auth/session"],
      "GET keys": session["GET keys"],
    };
    render(<ApiKeysPanel />);
    fireEvent.click(await signInButton());
    expect(await screen.findByText(`Signed in as ${owner.publicKey()}`)).toBeTruthy();
    expect(kit.signMessage).toHaveBeenCalledTimes(1);
    expect(status().textContent).toBe("Signed in.");
  });

  test("a contract account the wallet signs for signs in through the contract challenge", async () => {
    routes = contractRoutes();
    kit.address = CONTRACT;
    kit.signAuthEntry = mock(async (preimage: string) => ({
      signedAuthEntry: Buffer.from(owner.sign(Buffer.from(hashOf(preimage)))).toString("base64"),
      signerAddress: owner.publicKey(),
    }));
    render(<ApiKeysPanel />);
    fireEvent.click(await signInButton());
    expect(await screen.findByText(`Signed in as ${CONTRACT}`)).toBeTruthy();
    expect(requests).not.toContain("POST auth/challenge");
    expect(bodies["POST auth/contract/mainnet/challenge"]).toEqual([{ address: CONTRACT }]);
    const [sent] = bodies["POST auth/contract/mainnet/session"] as {
      address: string;
      authorizationEntries: string;
    }[];
    expect(sent.address).toBe(CONTRACT);
    expect(signatureOf(sent.authorizationEntries, CONTRACT)).not.toBe("scvVoid");
  });

  test("a wallet that cannot sign for a contract account leads to the steps by hand", async () => {
    routes = contractRoutes();
    kit.address = CONTRACT;
    render(<ApiKeysPanel />);
    fireEvent.click(await signInButton());
    const callout = await screen.findByRole("alert");
    expect(callout.textContent).toContain("Sign the contract account's challenge by hand");
    const input = screen.getByRole("textbox", { name: "Contract account" }) as HTMLInputElement;
    expect(input.value).toBe(CONTRACT);
    expect(requests).not.toContain("POST auth/contract/mainnet/session");
  });

  test("signs in a contract account by hand with a pasted signed entry", async () => {
    routes = contractRoutes("testnet");
    render(<ApiKeysPanel />);
    await signInButton();
    fireEvent.click(screen.getByText("Sign in with a contract account (C...)"));
    fireEvent.change(screen.getByRole("textbox", { name: "Contract account" }), {
      target: { value: CONTRACT },
    });
    fireEvent.click(screen.getByRole("radio", { name: "Testnet" }));
    fireEvent.click(screen.getByRole("button", { name: "Get the sign-in challenge" }));
    const entry = await screen.findByText(clientEntryXdr());
    expect(entry).toBeTruthy();

    fireEvent.change(screen.getByRole("textbox", { name: "Signed entry" }), {
      target: { value: await signedClientEntry(Networks.TESTNET) },
    });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText(`Signed in as ${CONTRACT}`)).toBeTruthy();
    const [sent] = bodies["POST auth/contract/testnet/session"] as {
      authorizationEntries: string;
    }[];
    expect(signatureOf(sent.authorizationEntries, CONTRACT)).toBe("scvVec");
  });

  test("refuses a pasted entry for another account before any session is asked for", async () => {
    routes = contractRoutes();
    render(<ApiKeysPanel />);
    await signInButton();
    fireEvent.click(screen.getByText("Sign in with a contract account (C...)"));
    fireEvent.change(screen.getByRole("textbox", { name: "Contract account" }), {
      target: { value: CONTRACT },
    });
    fireEvent.click(screen.getByRole("button", { name: "Get the sign-in challenge" }));
    await screen.findByText(clientEntryXdr());
    fireEvent.change(screen.getByRole("textbox", { name: "Signed entry" }), {
      target: { value: serverEntry().toXdr("base64") },
    });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(
      await screen.findByText(/not this challenge's entry signed for this account/)
    ).toBeTruthy();
    expect(requests).not.toContain("POST auth/contract/mainnet/session");
  });

  test("explains a network where contract-account sign-in is not set up", async () => {
    routes = {
      ...contractRoutes(),
      "POST auth/contract/mainnet/challenge": {
        status: 503,
        body: { error: { code: "contract_sign_in_unavailable", message: "Off." } },
      },
    };
    render(<ApiKeysPanel />);
    await signInButton();
    fireEvent.click(screen.getByText("Sign in with a contract account (C...)"));
    fireEvent.change(screen.getByRole("textbox", { name: "Contract account" }), {
      target: { value: CONTRACT },
    });
    fireEvent.click(screen.getByRole("button", { name: "Get the sign-in challenge" }));
    expect(await screen.findByText(/not available on this network yet/)).toBeTruthy();
  });

  test("checks the address before asking for a challenge", async () => {
    routes = contractRoutes();
    render(<ApiKeysPanel />);
    await signInButton();
    fireEvent.click(screen.getByText("Sign in with a contract account (C...)"));
    fireEvent.change(screen.getByRole("textbox", { name: "Contract account" }), {
      target: { value: owner.publicKey() },
    });
    fireEvent.click(screen.getByRole("button", { name: "Get the sign-in challenge" }));
    expect(await screen.findByText(/It starts with C/)).toBeTruthy();
    expect(requests).not.toContain("POST auth/contract/mainnet/challenge");
  });

  test("explains a wallet that cannot sign a message, after it is picked", async () => {
    routes = { "GET auth/session": unauthorized };
    kit.walletId = ALBEDO_ID;
    render(<ApiKeysPanel />);
    fireEvent.click(await signInButton());
    const callout = await screen.findByRole("alert");
    expect(callout.textContent).toContain("Albedo cannot sign in here");
    expect(kit.signMessage).not.toHaveBeenCalled();
  });

  test("refuses a signature from another account before any session is asked for", async () => {
    routes = {
      "GET auth/session": unauthorized,
      "POST auth/challenge": { status: 200, body: { message: "challenge text" } },
    };
    const other = Keypair.random();
    kit.signMessage = mock(async (message: string) => ({
      signedMessage: Buffer.from(other.signMessage(message)).toString("base64"),
      signerAddress: other.publicKey(),
    }));
    render(<ApiKeysPanel />);
    const button = await signInButton();
    fireEvent.click(button);
    const error = await screen.findByText(/signed with a different account/);
    expect(requests).not.toContain("POST auth/session");
    await waitFor(() => expect(button.getAttribute("aria-describedby")).toBe("api-keys-error"));
    expect(error.closest("#api-keys-error")).toBeTruthy();
  });

  describe("an account from the email sign-in", () => {
    const EMAIL = "owner@example.test";

    /** Stands in for the loaded Pollar card: the account an email login hands over, with the
     *  address and a signer only, as the real card does. */
    function emailSlot(account: PollarAccount) {
      return function EmailSlot({ signedIn: done, onAccount }: PollarSignInProps) {
        if (done) return null;
        return (
          <button type="button" onClick={() => onAccount(account)}>
            Finish email sign-in
          </button>
        );
      };
    }

    const finish = async () =>
      fireEvent.click(await screen.findByRole("button", { name: "Finish email sign-in" }));
    const notContract = async (): Promise<string> => {
      throw new Error("not a contract account");
    };

    test("a smart account signs the contract challenge through Pollar", async () => {
      routes = contractRoutes();
      const sign = mock(async () => null);
      const signContractChallenge = mock(async (challenge: { authorizationEntries: string }) => {
        const [, server] = xdr.decodeArray(
          xdr.SorobanAuthorizationEntry,
          challenge.authorizationEntries,
          "base64"
        );
        const signed = await authorizeEntry(
          unsigned(CONTRACT),
          owner,
          VALID_UNTIL,
          Networks.PUBLIC
        );
        return xdr.encodeArray(xdr.SorobanAuthorizationEntry, [signed, server!], "base64");
      });
      const Slot = emailSlot({ address: CONTRACT, smart: true, sign, signContractChallenge });
      render(<ApiKeysPanel pollar={Slot} />);
      await finish();
      expect(await screen.findByText(`Signed in as ${CONTRACT}`)).toBeTruthy();
      expect(sign).not.toHaveBeenCalled();
      expect(signContractChallenge).toHaveBeenCalledTimes(1);
      expect(requests).not.toContain("POST auth/challenge");
    });

    test("a smart account Pollar cannot sign for is shown the steps by hand", async () => {
      routes = contractRoutes();
      const Slot = emailSlot({
        address: CONTRACT,
        smart: true,
        sign: async () => null,
        signContractChallenge: notContract,
      });
      render(<ApiKeysPanel pollar={Slot} />);
      await finish();
      const callout = await screen.findByRole("alert");
      expect(callout.textContent).toContain("Sign the contract account's challenge by hand");
      expect(requests).not.toContain("POST auth/contract/mainnet/session");
    });

    test("goes through the same challenge and cookie session, and sends no email", async () => {
      const session = signedIn();
      routes = {
        "GET auth/session": unauthorized,
        "POST auth/challenge": { status: 200, body: { message: "challenge text" } },
        "POST auth/session": session["GET auth/session"],
        "GET keys": session["GET keys"],
      };
      const sign = mock(async (message: string) =>
        Buffer.from(owner.signMessage(message)).toString("base64")
      );
      const Slot = emailSlot({
        address: owner.publicKey(),
        smart: false,
        sign,
        signContractChallenge: notContract,
      });
      render(<ApiKeysPanel pollar={Slot} />);
      await finish();
      expect(await screen.findByText(`Signed in as ${owner.publicKey()}`)).toBeTruthy();
      expect(sign).toHaveBeenCalledWith("challenge text");
      expect(bodies["POST auth/challenge"]).toEqual([{ address: owner.publicKey() }]);
      expect(bodies["POST auth/session"]).toHaveLength(1);
      const [sent] = bodies["POST auth/session"] as Record<string, unknown>[];
      expect(Object.keys(sent).sort()).toEqual(["address", "message", "signature"]);
      expect(sent.address).toBe(owner.publicKey());
      expect(sent.message).toBe("challenge text");
      expect(JSON.stringify(bodies)).not.toContain(EMAIL);
      expect(status().textContent).toBe("Signed in.");
    });

    test("refuses a signature from another key before any session is asked for", async () => {
      routes = {
        "GET auth/session": unauthorized,
        "POST auth/challenge": { status: 200, body: { message: "challenge text" } },
      };
      const other = Keypair.random();
      const Slot = emailSlot({
        address: owner.publicKey(),
        smart: false,
        sign: async (message) => Buffer.from(other.signMessage(message)).toString("base64"),
        signContractChallenge: notContract,
      });
      render(<ApiKeysPanel pollar={Slot} />);
      await finish();
      expect(await screen.findByText(/could not verify your wallet's signature/)).toBeTruthy();
      expect(requests).toContain("POST auth/challenge");
      expect(requests).not.toContain("POST auth/session");
    });
  });

  describe("creating a key with a label and a scope", () => {
    const createButton = () => screen.findByRole("button", { name: "Create key" });
    const labelInput = () => screen.findByRole("textbox", { name: "Label (optional)" });
    const posted = () => bodies["POST keys"] ?? [];
    const apiError = (status: number, code: string): Reply => ({
      status,
      body: { error: { code, message: `API says ${code}.` } },
    });

    test("sends an empty body for no label and every network", async () => {
      routes = signedIn();
      render(<ApiKeysPanel />);
      fireEvent.click(await createButton());
      await screen.findByText(NEW_KEY);
      expect(posted()).toEqual([{}]);
    });

    test("sends the trimmed label and the chosen network, then resets the form", async () => {
      routes = signedIn();
      render(<ApiKeysPanel />);
      const input = (await labelInput()) as HTMLInputElement;
      fireEvent.change(input, { target: { value: "  ops server  " } });
      fireEvent.click(screen.getByRole("radio", { name: "Mainnet only" }));
      fireEvent.click(await createButton());
      await screen.findByText(NEW_KEY);
      expect(posted()).toEqual([{ label: "ops server", networks: ["mainnet"] }]);
      expect(input.value).toBe("");
      expect(
        (screen.getByRole("radio", { name: "All networks" }) as HTMLInputElement).checked
      ).toBe(true);
    });

    test("leaves out a blank label and sends testnet only", async () => {
      routes = signedIn();
      render(<ApiKeysPanel />);
      fireEvent.change(await labelInput(), { target: { value: "   " } });
      fireEvent.click(screen.getByRole("radio", { name: "Testnet only" }));
      fireEvent.click(await createButton());
      await screen.findByText(NEW_KEY);
      expect(posted()).toEqual([{ networks: ["testnet"] }]);
    });

    test("groups the scope in a fieldset with a hint that it is fixed and kept on rotation", async () => {
      routes = signedIn();
      render(<ApiKeysPanel />);
      const group = await screen.findByRole("group", { name: "Networks" });
      expect(group.tagName).toBe("FIELDSET");
      const radios = screen.getAllByRole("radio") as HTMLInputElement[];
      expect(radios.map((r) => r.labels?.[0]?.textContent)).toEqual([
        "All networks",
        "Mainnet only",
        "Testnet only",
      ]);
      expect(new Set(radios.map((r) => r.name)).size).toBe(1);
      expect(radios[0].checked).toBe(true);
      const hint = document.getElementById(group.getAttribute("aria-describedby")!)!;
      expect(hint.textContent).toContain("Scope is fixed when the key is created");
      expect(hint.textContent).toContain("rotating the key keeps it");
      expect(hint.textContent).toContain("refused on routes that take no network");
    });

    test("counts the label in characters and announces the limit", async () => {
      routes = signedIn();
      render(<ApiKeysPanel />);
      const input = await labelInput();
      expect(screen.getByText("0/64")).toBeTruthy();
      fireEvent.change(input, { target: { value: "🔑".repeat(64) } });
      expect(screen.getByText("64/64")).toBeTruthy();
      expect(screen.getByText("The label is at the 64-character limit.")).toBeTruthy();

      fireEvent.click(await createButton());
      await screen.findByText(NEW_KEY);
      expect(posted()).toEqual([{ label: "🔑".repeat(64) }]);
    });

    test("refuses a label over 64 characters before sending, on the field", async () => {
      routes = signedIn();
      render(<ApiKeysPanel />);
      const input = await labelInput();
      fireEvent.change(input, { target: { value: "a".repeat(65) } });
      fireEvent.click(await createButton());
      const error = await screen.findByText("Use up to 64 printable characters.");
      await expectFocused(input, "label after a long label");
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expect(input.getAttribute("aria-describedby")).toContain(error.closest("p")!.id);
      expect(posted()).toEqual([]);
    });

    test("refuses a label with a control or format character before sending", async () => {
      routes = signedIn();
      render(<ApiKeysPanel />);
      const input = await labelInput();
      fireEvent.change(input, { target: { value: "ops​server" } });
      fireEvent.click(await createButton());
      await screen.findByText("Use up to 64 printable characters.");
      expect(posted()).toEqual([]);
    });

    test("shows the API's invalid_label on the label field and focuses it", async () => {
      routes = { ...signedIn(), "POST keys": apiError(400, "invalid_label") };
      render(<ApiKeysPanel />);
      const input = await labelInput();
      fireEvent.change(input, { target: { value: "ops" } });
      fireEvent.click(await createButton());
      await screen.findByText("Use up to 64 printable characters.");
      await expectFocused(input, "label after invalid_label");
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expect(document.getElementById("api-keys-error")).toBeNull();
    });

    test("shows the API's invalid_networks on the scope group and focuses its first choice", async () => {
      routes = { ...signedIn(), "POST keys": apiError(400, "invalid_networks") };
      render(<ApiKeysPanel />);
      fireEvent.click(await createButton());
      const error = await screen.findByText("Choose all networks, mainnet only or testnet only.");
      const group = screen.getByRole("group", { name: "Networks" });
      expect(group.getAttribute("aria-describedby")!.split(" ")).toContain(error.id);
      await expectFocused(screen.getByRole("radio", { name: "All networks" }), "first scope");
      expect(document.getElementById("api-keys-error")).toBeNull();
    });

    test("explains key_limit_reached on the form and reloads the list", async () => {
      routes = { ...signedIn(), "POST keys": apiError(409, "key_limit_reached") };
      render(<ApiKeysPanel />);
      fireEvent.click(await createButton());
      const message = await screen.findByText(
        `You already have ${MAX_ACTIVE_KEYS} active keys. Revoke one to create another.`
      );
      await waitFor(() => expect(requests.filter((r) => r === "GET keys")).toHaveLength(2));
      const button = await createButton();
      expect(button.getAttribute("aria-describedby")).toContain(message.closest("[id]")!.id);
      expect(document.getElementById("api-keys-error")).toBeNull();
    });

    test("leaves any other create error to the panel", async () => {
      routes = { ...signedIn(), "POST keys": apiError(400, "invalid_body") };
      render(<ApiKeysPanel />);
      fireEvent.click(await createButton());
      const error = await screen.findByText("API says invalid_body.");
      expect(error.closest("#api-keys-error")).toBeTruthy();
    });
  });

  describe("the key list", () => {
    const listed = (keys: unknown[]): Record<string, Reply> => ({
      ...signedIn(),
      "GET keys": { status: 200, body: { keys, usage: { today: 1, last30Days: 2 } } },
    });

    test("shows each key's label, scope, last use and counts", async () => {
      const used = "2026-03-04T05:06:07.000Z";
      routes = listed([
        entry(1, { label: "Production", networks: ["mainnet"], lastUsedAt: used }),
        entry(2, { networks: ["testnet"], usage: null }),
        entry(3, { networks: ["mainnet", "testnet"] }),
      ]);
      render(<ApiKeysPanel />);
      await screen.findByText("Production");
      const rows = screen
        .getAllByRole("listitem")
        .filter((li) => li.textContent?.includes("Created"));
      expect(rows).toHaveLength(3);
      const [production, untitled, both] = rows;

      expect(production.textContent).toContain("Production");
      expect(production.textContent).toContain("Mainnet only");
      expect(production.textContent).toContain("Last used");
      expect(production.querySelector("time")?.getAttribute("datetime")).toBe(used);
      expect(production.textContent).toContain("3 today · 40 in 30 days · 2 rate-limited");

      expect(untitled.textContent).toContain("Untitled key");
      expect(untitled.textContent).toContain("Testnet only");
      expect(untitled.textContent).toContain("Never used");
      expect(untitled.textContent).toContain("Usage unavailable");
      expect(untitled.textContent).not.toContain("today");

      expect(both.textContent).toContain("All networks");
      expect(screen.getByText("Last used is updated within a minute of a request.")).toBeTruthy();
    });

    test("names each Manage button uniquely, even for keys without a label", async () => {
      routes = listed([entry(1), entry(2)]);
      render(<ApiKeysPanel />);
      const buttons = await screen.findAllByRole("button", { name: /^Manage Untitled key/ });
      const names = buttons.map((b) => b.getAttribute("aria-label"));
      expect(names).toHaveLength(2);
      expect(new Set(names).size).toBe(2);
    });

    test("disables create at the active-key limit and names the next step", async () => {
      const keys = [1, 2, 3, 4, 5].map((n) => entry(n));
      routes = listed([...keys, entry(6, { revokedAt: "2026-02-01T00:00:00.000Z" })]);
      render(<ApiKeysPanel />);
      await screen.findByText("1 revoked or rotated");
      const button = screen.getByRole("button", { name: "Create key" }) as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      const next = document.getElementById(button.getAttribute("aria-describedby")!)!;
      expect(next.textContent).toContain(`You have ${MAX_ACTIVE_KEYS} active keys`);
      expect(next.textContent).toContain("Revoke or rotate one under Manage");
      fireEvent.submit(button.closest("form")!);
      expect(requests).not.toContain("POST keys");
    });

    test("keeps create available below the limit", async () => {
      routes = listed([1, 2, 3, 4].map((n) => entry(n)));
      render(<ApiKeysPanel />);
      await screen.findAllByRole("button", { name: /^Manage/ });
      const button = screen.getByRole("button", { name: "Create key" }) as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      expect(screen.queryByText(/the most a wallet can hold/)).toBeNull();
    });
  });
});
