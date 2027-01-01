import { Address, type xdr } from "@stellar/stellar-sdk";
import {
  ledgerKeyId,
  type LedgerBatchReader,
  type LedgerEntriesReader,
} from "@/lib/stellar/contract-instance";

type Answer = ReadonlyMap<string, xdr.LedgerEntryData>;

/** The keys a sweep asked for with its account left out: the bytes before and after its name, or
 *  the key's `ledgerKeyId` when it names no account. */
export type SweptKeys = ReadonlyArray<string | readonly [before: Uint8Array, after: Uint8Array]>;

/**
 * One sweep's reads. Each key is fetched once, so a contract two steps look at is judged on one
 * answer. `expect` fetches keys the sweep is likely to need before it asks. The guess decides only
 * when a key is fetched: one nobody asks for is wasted, and one nobody expected, or whose fetch
 * ahead failed, costs its round trip.
 */
export class SweepReads {
  /** The ids of what the sweep itself asked for, expected or not. */
  readonly asked = new Set<string>();
  /** The part of it that no remembered list of pools stands in for. */
  readonly askedEveryTime = new Set<string>();
  /** What was fetched ahead. The answer is null when that fetch failed. */
  private guess: { ids: ReadonlySet<string>; answer: Promise<Answer | null> } = {
    ids: new Set(),
    answer: Promise.resolve(null),
  };
  private readonly answers = new Map<string, Promise<Answer>>();

  constructor(private readonly fetch: LedgerBatchReader) {}

  /** `ahead` is not the sweep's own reader, which refuses every read after one that failed. */
  expect(ids: string[], ahead: (ids: string[]) => Promise<Answer>): void {
    this.guess = { ids: new Set(ids), answer: ahead(ids).catch(() => null) };
  }

  readonly read: LedgerBatchReader = (keys) => {
    for (const key of keys) this.askedEveryTime.add(ledgerKeyId(key));
    return this.readForList(keys);
  };

  /** Reads what only a list of pools needs, so a sweep that remembers the list does not ask. */
  readonly readForList: LedgerBatchReader = async (keys) => {
    const { ids: expected, answer: ahead } = this.guess;
    const guessed: xdr.LedgerKey[] = [];
    const others: xdr.LedgerKey[] = [];
    for (const key of keys) {
      const id = ledgerKeyId(key);
      this.asked.add(id);
      (expected.has(id) ? guessed : others).push(key);
    }
    const [forGuessed, forOthers] = await Promise.all([
      guessed.length === 0 ? null : ahead.then((answer) => answer ?? this.fetchOnce(guessed)),
      this.fetchOnce(others),
    ]);
    const found = new Map<string, xdr.LedgerEntryData>();
    for (const key of keys) {
      const id = ledgerKeyId(key);
      const entry = (expected.has(id) ? forGuessed : forOthers)?.get(id);
      if (entry) found.set(id, entry);
    }
    return found;
  };

  private async fetchOnce(keys: xdr.LedgerKey[]): Promise<Answer> {
    const unasked = keys.filter((key) => !this.answers.has(ledgerKeyId(key)));
    if (unasked.length > 0) {
      const answer = this.fetch(unasked);
      for (const key of unasked) this.answers.set(ledgerKeyId(key), answer);
    }
    const found = new Map<string, xdr.LedgerEntryData>();
    const answers = new Set(keys.map((key) => this.answers.get(ledgerKeyId(key))!));
    for (const answer of await Promise.all(answers)) {
      for (const [id, entry] of answer) found.set(id, entry);
    }
    return found;
  }
}

/**
 * When a sweep's answers were taken. Calls made together can be answered a ledger or more apart, so
 * what one of them says of an entry may already count something another does not show.
 */
export class AnswerLedgers {
  /** The oldest ledger any answer so far came from. */
  oldest = Infinity;
  /** The latest ledger any answer names as the last to change each entry, by its key's id. */
  private readonly changed = new Map<string, number>();

  /** The same reader, with the ledger of every answer it gives noted here. */
  watch(rpc: LedgerEntriesReader): LedgerEntriesReader {
    return {
      getLedgerEntries: async (...keys) => {
        const answer = await rpc.getLedgerEntries(...keys);
        this.oldest = Math.min(this.oldest, answer.latestLedger);
        for (const { key, lastModifiedLedgerSeq = Infinity } of answer.entries ?? []) {
          const id = ledgerKeyId(key);
          this.changed.set(id, Math.max(this.changed.get(id) ?? 0, lastModifiedLedgerSeq));
        }
        return answer;
      },
    };
  }

  /** Whether every answer so far is from the ledger that last changed this entry or a later one.
   *  False when an answer did not say when that was. */
  allSince(key: xdr.LedgerKey): boolean {
    return this.isUnchangedSince(key, this.oldest);
  }

  /** Whether nothing has changed this entry after `ledger`. False when no answer says so. */
  isUnchangedSince(key: xdr.LedgerKey, ledger: number): boolean {
    const changed = this.changed.get(ledgerKeyId(key));
    return changed !== undefined && changed <= ledger;
  }
}

/** How a ledger key spells an account, type tags included: the account's 32 bytes alone can also
 *  turn up in another part of a key. */
const nameInKey = (account: string): Buffer => Buffer.from(new Address(account).toScVal().toXdr());

export function withoutAccount(account: string, ids: Iterable<string>): SweptKeys {
  const name = nameInKey(account);
  return Array.from(ids, (id) => {
    const raw = Buffer.from(id, "base64");
    const at = raw.indexOf(name);
    if (at === -1) return id;
    // Copies, because a view would keep the whole key in memory, account included.
    return [
      new Uint8Array(raw.subarray(0, at)),
      new Uint8Array(raw.subarray(at + name.length)),
    ] as const;
  });
}

/** The ids of the keys that sweep would have asked for had it read `account`: a guess, never an
 *  answer. */
export function idsFor(account: string, swept: SweptKeys): string[] {
  const name = nameInKey(account);
  return swept.map((key) =>
    typeof key === "string" ? key : Buffer.concat([key[0], name, key[1]]).toString("base64")
  );
}
