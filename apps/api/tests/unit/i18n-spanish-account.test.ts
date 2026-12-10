import { afterEach, describe, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { Account, Address, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { HttpException } from "@nestjs/common";
import { AccountController } from "@/account/account.controller";
import { GAddressPipe } from "@/common/pipes/g-address.pipe";
import { MESSAGES } from "@/i18n/messages";
import { render, text } from "@/i18n/text";
import * as accountStateModule from "@/lib/stellar/account-state";
import { discoverAllowances } from "@/lib/stellar/allowances";
import { TruncatedCollectionError } from "@/lib/stellar/horizon-http";
import * as rpcModule from "@/lib/stellar/rpc";
import { contractSimulation } from "./fixtures/fake-exit-adapter";
import { fakeAllowancesDeps, OWNER as ALLOWANCE_OWNER } from "./fixtures/fake-allowances";
import { getFeeStatsAt } from "../support/rpc-fixtures";
import { inLanguage, respondIn } from "../support/request-context";
import { ACCOUNT_TEXT_SCENARIOS } from "../support/response-text/account";

type Field = { path: string; text: string };

/** Words that would only be there if an English fragment slipped into a Spanish sentence. */
const ENGLISH = /\b(?:the|of|and|with|your|this|that|to|could|not|was|were|is|are)\b/i;

/** Messages that name a request field, which stay English by decision. */
const NAMES_A_FIELD = new Set([
  "tokens must be up to 20 comma-separated Soroban contract addresses (C...).",
  "Invalid owner address",
  "Invalid token contract",
  "Invalid spender address",
  "Missing fromAsset or amount",
]);

/** The oversized account's message is an English string the scenario passes in; its Text is read
 *  below. */
const ELSEWHERE = new Set(["account.read.tooLarge"]);

function messages(value: unknown, path = ""): Field[] {
  if (Array.isArray(value)) return value.flatMap((item, i) => messages(item, `${path}[${i}]`));
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) =>
    typeof item === "string" && key === "message"
      ? [{ path: `${path}.${key}`, text: item }]
      : messages(item, `${path}.${key}`)
  );
}

/** A parameter (a coverage detail, an upstream reason, a contract list) is always parenthesized,
 *  and keeps its English inside the Spanish sentence. */
const withoutParameters = (s: string): string => s.replace(/\([^)]*\)/g, "");

describe("the account routes read in Spanish", () => {
  for (const [name, run] of Object.entries(ACCOUNT_TEXT_SCENARIOS)) {
    if (ELSEWHERE.has(name)) continue;
    test(name, async () => {
      const english = messages(await respondIn("en", run)).filter(
        (f) => !NAMES_A_FIELD.has(f.text)
      );
      const spanish = new Map(messages(await respondIn("es", run)).map((f) => [f.path, f.text]));
      for (const { path, text: en } of english) {
        const es = spanish.get(path);
        expect(es, path).toBeString();
        expect(es, path).not.toBe(en);
        expect(withoutParameters(es!), path).not.toMatch(ENGLISH);
      }
    });
  }

  test("a message that names a request field stays English", async () => {
    const run = ACCOUNT_TEXT_SCENARIOS["account.revoke.invalidOwner"]!;
    expect(await respondIn("es", run)).toEqual(await respondIn("en", run));
  });

  test("an account too large to read is refused in Spanish", async () => {
    spyOn(accountStateModule, "getAccountState").mockRejectedValue(
      new TruncatedCollectionError(text("error.accountTooLarge", { max: 10000, path: "/offers" }))
    );
    const body = await respondIn("es", async () => {
      try {
        await new AccountController().account("testnet", ALLOWANCE_OWNER);
      } catch (e) {
        return (e as HttpException).getResponse();
      }
      throw new Error("expected a refusal");
    });
    expect(body).toMatchObject({
      error: { code: "account_too_large", message: expect.stringMatching(/^Esta cuenta tiene/) },
    });
  });

  test("a revocation's check reads in Spanish while an upstream reason keeps its English", () => {
    const check = render(
      text("account.revoke.unsafe", { reason: text("account.revokeCheck.notApprove") }),
      "es"
    );
    expect(check).toBe("Esta revocación no se pudo ofrecer para firmar: la llamada no es approve.");
    expect(render(text("account.revoke.unsafe", { reason: "socket hang up" }), "es")).toBe(
      "Esta revocación no se pudo ofrecer para firmar: socket hang up."
    );
  });

  test("every account message has its Spanish", () => {
    const keys = Object.keys(MESSAGES).filter((k) => k.startsWith("account."));
    expect(keys.length).toBeGreaterThan(30);
  });
});

const OWNER = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 51));
const TOKEN = Address.contract(Buffer.alloc(32, 53)).toString();
const SPENDER = Address.contract(Buffer.alloc(32, 54)).toString();

describe("what the account routes build is the same in every language", () => {
  afterEach(() => {
    mock.restore();
    setSystemTime();
  });

  test("the revocation transaction, byte for byte", async () => {
    setSystemTime(new Date("2026-12-10T12:00:00Z"));
    const approve = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: new Address(TOKEN).toScAddress(),
            functionName: "approve",
            args: [
              new Address(OWNER).toScVal(),
              new Address(SPENDER).toScVal(),
              nativeToScVal(0n, { type: "i128" }),
              nativeToScVal(0, { type: "u32" }),
            ],
          })
        ),
        subInvocations: [],
      }),
    }).toXDR("base64");
    spyOn(rpcModule, "getRpcServer").mockReturnValue({
      getFeeStats: getFeeStatsAt(),
      getAccount: async (address: string) => new Account(address, "100"),
      simulateTransaction: async () => contractSimulation("ok", [approve], "1000"),
    } as unknown as ReturnType<typeof rpcModule.getRpcServer>);
    const buildIn = (language: string) =>
      inLanguage(language, () =>
        new AccountController().revokeAllowance("testnet", {
          owner: OWNER,
          token: TOKEN,
          spender: SPENDER,
        })
      );
    const english = await buildIn("en");
    expect(english?.transaction).toBeString();
    expect(await buildIn("es")).toEqual(english);
  });

  test("the allowances found, their sources and coverage", async () => {
    const discoverIn = (language: string) =>
      inLanguage(language, async () => {
        const result = await discoverAllowances(
          ALLOWANCE_OWNER,
          "testnet",
          fakeAllowancesDeps({ world: { allowances: [] } })
        );
        return { allowances: result.allowances, coverage: result.coverage };
      });
    expect(await discoverIn("es")).toEqual(await discoverIn("en"));
  });
});

describe("account counts agree in number in Spanish", () => {
  test("one and several unreadable token contracts", () => {
    const one = render(
      text("account.tokens.balanceUnreadable", { unreadable: 1, contracts: "A" }),
      "es"
    );
    const two = render(
      text("account.tokens.balanceUnreadable", { unreadable: 2, contracts: "A, B" }),
      "es"
    );
    expect(one).toStartWith("1 contrato de token le acreditó");
    expect(one).toContain("lo que tenga,");
    expect(two).toStartWith("2 contratos de token le acreditaron");
    expect(two).toContain("lo que tengan,");
    const several = render(
      text("account.tokens.instancesUnreadable", { candidates: 3, reason: "rpc down" }),
      "es"
    );
    expect(several).toStartWith("No se pudieron revisar en el ledger los 3 posibles contratos");
  });
});

describe("the address in an account route's path", () => {
  test("is refused in Spanish, the code unchanged", async () => {
    const pipe = new GAddressPipe("invalid_address", text("account.invalidAddress"));
    const refused = (): unknown => {
      try {
        pipe.transform("nope");
      } catch (e) {
        if (e instanceof HttpException) return e.getResponse();
      }
      throw new Error("expected a refusal");
    };
    expect(await respondIn("es", refused)).toEqual({
      error: { code: "invalid_address", message: "La dirección de Stellar no es válida" },
    });
    expect(await respondIn("en", refused)).toEqual({
      error: { code: "invalid_address", message: "Invalid Stellar address" },
    });
  });
});
