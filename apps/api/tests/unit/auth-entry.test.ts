import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Address, Keypair, StrKey, xdr } from "@stellar/stellar-sdk";
import { soleAccountEntry, unsignedEntry } from "@/lib/stellar/auth-entry";

const SOURCE = readFileSync(join(import.meta.dir, "../../src/lib/stellar/auth-entry.ts"), "utf8");

describe("auth-entry stays a pure module", () => {
  test("imports only the Stellar SDK and node:crypto", () => {
    const specifiers = [
      ...SOURCE.matchAll(/\bfrom\s+["']([^"']+)["']|\b(?:import|require)\s*\(\s*["']([^"']+)["']/g),
    ].map((m) => m[1] ?? m[2]);
    expect(specifiers.sort()).toEqual(["@stellar/stellar-sdk", "node:crypto"]);
  });

  test("reads no environment", () => {
    expect(SOURCE).not.toMatch(/process\.env|\bBun\.env\b|import\.meta\.env/);
  });
});

describe("soleAccountEntry", () => {
  const account = StrKey.encodeContract(Buffer.alloc(32, 7));
  const other = Keypair.random().publicKey();
  const invocation = new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(StrKey.encodeContract(Buffer.alloc(32, 1))).toScAddress(),
        functionName: "f",
        args: [],
      })
    ),
    subInvocations: [],
  });

  test("returns the account's one entry, letting listed others through", () => {
    const mine = unsignedEntry(account, invocation);
    expect(
      soleAccountEntry([mine, unsignedEntry(other, invocation)], account, [other])?.entry
    ).toBe(mine);
  });

  test("refuses two entries for the account, none, or an unlisted address", () => {
    const mine = unsignedEntry(account, invocation);
    expect(soleAccountEntry([mine, unsignedEntry(account, invocation)], account, [])).toBeNull();
    expect(soleAccountEntry([], account, [])).toBeNull();
    expect(soleAccountEntry([mine, unsignedEntry(other, invocation)], account, [])).toBeNull();
  });

  test("refuses an entry for a third account or contract beside the account's own", () => {
    const mine = unsignedEntry(account, invocation);
    const thirdContract = StrKey.encodeContract(Buffer.alloc(32, 8));
    for (const third of [Keypair.random().publicKey(), thirdContract]) {
      expect(
        soleAccountEntry([mine, unsignedEntry(third, invocation)], account, [other])
      ).toBeNull();
    }
  });

  test("refuses source-account credentials", () => {
    const source = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: invocation,
    });
    expect(soleAccountEntry([unsignedEntry(account, invocation), source], account, [])).toBeNull();
  });
});
