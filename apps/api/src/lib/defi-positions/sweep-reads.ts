import { Address, xdr } from "@stellar/stellar-sdk";
import type { LedgerBatchReader } from "@/lib/stellar/contract-instance";

type Answer = ReadonlyMap<string, xdr.LedgerEntryData>;

/** Ledger keys by their base64 XDR. */
type KeysById = ReadonlyMap<string, xdr.LedgerKey>;

/** The keys a sweep asked for with its account left out: the bytes before and after its name, or
 *  the key itself when it names no account. */
export type SweptKeys = ReadonlyArray<
  xdr.LedgerKey | readonly [before: Uint8Array, after: Uint8Array]
>;

/**
 * One sweep's reads. Each key is fetched once, so a contract two steps look at is judged on one
 * answer. `expect` fetches keys the sweep is likely to need before it asks. The guess decides only
 * when a key is fetched: one nobody asks for is wasted, and one nobody expected, or whose fetch
 * ahead failed, costs its round trip.
 */
export class SweepReads {
  /** What the sweep itself asked for, expected or not. */
  readonly asked = new Map<string, xdr.LedgerKey>();
  /** The part of it that no remembered list of pools stands in for. */
  readonly askedEveryTime = new Map<string, xdr.LedgerKey>();
  /** Null when the fetch ahead failed. */
  private readonly expected = new Map<string, Promise<Answer | null>>();
  private readonly answers = new Map<string, Promise<Answer>>();

  constructor(private readonly fetch: LedgerBatchReader) {}

  /** `ahead` is not the sweep's own reader, which refuses every read after one that failed. */
  expect(keys: xdr.LedgerKey[], ahead: LedgerBatchReader): void {
    const answer = ahead(keys).catch(() => null);
    for (const key of keys) this.expected.set(key.toXdr("base64"), answer);
  }

  readonly read: LedgerBatchReader = (keys) => {
    for (const key of keys) this.askedEveryTime.set(key.toXdr("base64"), key);
    return this.readForList(keys);
  };

  /** Reads what only a list of pools needs, so a sweep that remembers the list does not ask. */
  readonly readForList: LedgerBatchReader = async (keys) => {
    const found = new Map<string, xdr.LedgerEntryData>();
    await Promise.all(
      keys.map(async (key) => {
        const id = key.toXdr("base64");
        this.asked.set(id, key);
        const answer = (await this.expected.get(id)) ?? (await this.answerFor(id, key));
        const entry = answer.get(id);
        if (entry) found.set(id, entry);
      })
    );
    return found;
  };

  private answerFor(id: string, key: xdr.LedgerKey): Promise<Answer> {
    let answer = this.answers.get(id);
    if (!answer) this.answers.set(id, (answer = this.fetch([key])));
    return answer;
  }
}

/** How a ledger key spells an account, type tags included: the account's 32 bytes alone can also
 *  turn up in another part of a key. */
const nameInKey = (account: string): Buffer => Buffer.from(new Address(account).toScVal().toXdr());

export function withoutAccount(account: string, keys: KeysById): SweptKeys {
  const name = nameInKey(account);
  return [...keys].map(([id, key]) => {
    const raw = Buffer.from(id, "base64");
    const at = raw.indexOf(name);
    if (at === -1) return key;
    // Copies, because a view would keep the whole key in memory, account included.
    return [
      new Uint8Array(raw.subarray(0, at)),
      new Uint8Array(raw.subarray(at + name.length)),
    ] as const;
  });
}

/** The keys that sweep would have asked for had it read `account`: a guess, never an answer. */
export function keysFor(account: string, swept: SweptKeys): xdr.LedgerKey[] {
  const name = nameInKey(account);
  return swept.map((key) =>
    key instanceof Array ? xdr.LedgerKey.fromXdr(Buffer.concat([key[0], name, key[1]])) : key
  );
}
