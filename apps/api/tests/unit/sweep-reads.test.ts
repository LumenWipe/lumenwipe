import { expect, test } from "bun:test";
import { Contract, Keypair, StrKey, xdr } from "@stellar/stellar-sdk";
import { keysFor, withoutAccount } from "@/lib/defi-positions/sweep-reads";
import { addressVal, contractDataKey, variantVal } from "@/lib/defi-positions/testnet-direct-read";
import { randomContract } from "./fixtures/amm-ledger";

const [TOKEN, POOL, STAKE, VAULT] = Array.from({ length: 4 }, randomContract);

/** One key of each shape a sweep asks for: two that name no account, then four that do. */
const keysOf = (account: string): xdr.LedgerKey[] => [
  new Contract(TOKEN!).getFootprint(),
  contractDataKey(TOKEN!, variantVal("PairAddressesNIndexed", xdr.ScVal.scvU32(18))),
  contractDataKey(TOKEN!, variantVal("Balance", addressVal(account))),
  contractDataKey(POOL!, variantVal("Positions", addressVal(account))),
  contractDataKey(STAKE!, addressVal(account)),
  contractDataKey(
    VAULT!,
    variantVal("Vault", xdr.ScVal.scvVec([addressVal(account), xdr.ScVal.scvSymbol("USD")]))
  ),
];

const hex = (keys: xdr.LedgerKey[]): string[] => keys.map((key) => key.toXdr("hex"));
const byId = (keys: xdr.LedgerKey[]) => new Map(keys.map((key) => [key.toXdr("base64"), key]));

/** Accounts whose 32 bytes are any 32 consecutive bytes of those keys, and the all-zero one. */
const oddAccounts = (): string[] => {
  const windows = keysOf(Keypair.random().publicKey()).flatMap((key) => {
    const raw = Buffer.from(key.toXdr());
    return Array.from({ length: raw.length - 31 }, (_, at) => raw.subarray(at, at + 32));
  });
  return [Buffer.alloc(32), ...windows].map((bytes) => StrKey.encodeEd25519PublicKey(bytes));
};

test("one account's keys become the next one's, whatever bytes the first is made of", () => {
  const next = Keypair.random().publicKey();
  const accounts = [Keypair.random().publicKey(), ...oddAccounts()];
  expect(accounts.length).toBeGreaterThan(300);
  for (const account of accounts) {
    const kept = withoutAccount(account, byId(keysOf(account)));
    expect(hex(keysFor(next, kept))).toEqual(hex(keysOf(next)));
    expect(hex(keysFor(account, kept))).toEqual(hex(keysOf(account)));
  }
});

test("what is kept of a sweep does not hold the account it read, seen or unseen", () => {
  const account = Keypair.random().publicKey();
  const kept = withoutAccount(account, byId(keysOf(account)));
  // The memory behind each part, which is more than the part when it is a view.
  const memory = Buffer.concat(
    kept.flatMap((key) =>
      Array.isArray(key)
        ? key.map((part: Uint8Array) => new Uint8Array(part.buffer))
        : [new Uint8Array((key as xdr.LedgerKey).toXdr())]
    )
  );
  expect(memory.includes(Buffer.from(StrKey.decodeEd25519PublicKey(account)))).toBe(false);
});
