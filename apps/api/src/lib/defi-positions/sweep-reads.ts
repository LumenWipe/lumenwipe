import { StrKey, xdr } from "@stellar/stellar-sdk";
import type { LedgerBatchReader } from "@/lib/stellar/contract-instance";

/** Ledger keys by their base64 XDR. */
type KeysById = ReadonlyMap<string, xdr.LedgerKey>;

/** The keys one sweep asked for, and the account it swept. */
export interface SweptKeys {
  account: string;
  keys: KeysById;
}

/**
 * One sweep's reads. Each key is fetched once, so a contract two steps look at is judged on one
 * answer. `expect` fetches keys the sweep is likely to need before it asks. The guess decides only
 * when a key is fetched: one nobody asks for is wasted, one nobody expected costs its round trip.
 */
export class SweepReads {
  /** What the sweep itself asked for, expected or not. */
  readonly asked = new Map<string, xdr.LedgerKey>();
  private readonly answers = new Map<string, Promise<Map<string, xdr.LedgerEntryData>>>();

  constructor(private readonly fetch: LedgerBatchReader) {}

  expect(keys: xdr.LedgerKey[]): void {
    this.request(new Map(keys.map((key) => [key.toXdr("base64"), key])));
  }

  readonly read: LedgerBatchReader = async (keys) => {
    const wanted = new Map(keys.map((key) => [key.toXdr("base64"), key]));
    for (const [id, key] of wanted) this.asked.set(id, key);
    this.request(wanted);
    const found = new Map<string, xdr.LedgerEntryData>();
    for (const id of wanted.keys()) {
      const entry = (await this.answers.get(id))?.get(id);
      if (entry) found.set(id, entry);
    }
    return found;
  };

  private request(wanted: KeysById): void {
    const missing = [...wanted].filter(([id]) => !this.answers.has(id));
    if (missing.length === 0) return;
    const answer = this.fetch(missing.map(([, key]) => key));
    // A key that was only expected may never be read, and its failure must not go unhandled.
    answer.catch(() => undefined);
    for (const [id] of missing) this.answers.set(id, answer);
  }
}

/** The keys that sweep would have asked for had it swept `account`: a guess, never an answer. */
export function sameKeysFor(account: string, swept: SweptKeys): xdr.LedgerKey[] {
  if (swept.account === account) return [...swept.keys.values()];
  const from = StrKey.decodeEd25519PublicKey(swept.account);
  const to = StrKey.decodeEd25519PublicKey(account);
  return [...swept.keys].map(([id, key]) => {
    const raw = Buffer.from(id, "base64");
    const at = raw.indexOf(from);
    if (at === -1) return key;
    raw.set(to, at);
    return xdr.LedgerKey.fromXdr(raw);
  });
}
