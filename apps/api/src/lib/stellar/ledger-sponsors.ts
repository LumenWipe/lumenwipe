import { StrKey, xdr } from "@stellar/stellar-sdk";
import { LiveReadError } from "@/lib/stellar/live-trustline";
import { RPC_LEDGER_KEY_LIMIT } from "@/lib/stellar/live-ledger";
import { text } from "@/i18n/text";

/**
 * The raw `getLedgerEntries` call. Only the raw answer carries `extXdr`, where the ledger keeps an
 * entry's sponsor: the SDK's parsed `getLedgerEntries` drops it.
 */
export interface RawLedgerReader {
  _getLedgerEntries(...keys: xdr.LedgerKey[]): Promise<unknown>;
}

export const LEDGER_SPONSORS_LABEL = text("live.ledgerSponsors");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Who pays an entry's reserve, from its extension: null for its owner. Throws when unknown. */
export function sponsorOf(extXdr: unknown): string | null {
  if (typeof extXdr !== "string") throw new LiveReadError(LEDGER_SPONSORS_LABEL);
  let ext: xdr.LedgerEntryExt;
  try {
    ext = xdr.LedgerEntryExt.fromXDR(extXdr, "base64");
  } catch {
    throw new LiveReadError(LEDGER_SPONSORS_LABEL);
  }
  if (ext.type !== "v1") return null;
  const sponsor = ext.v1.sponsoringId;
  if (!sponsor) return null;
  return StrKey.encodeEd25519PublicKey(Buffer.from(sponsor.ed25519.value));
}

/**
 * Who sponsors each entry, in the order of `keys`: a G address, or null for one its owner pays for.
 * Every entry asked for must come back with its extension: a failed read, an entry the ledger does
 * not hold, or a provider that does not send `extXdr` throws `LiveReadError`, so an unknown sponsor
 * is never read as "unsponsored".
 */
export async function readLedgerSponsors(
  server: RawLedgerReader,
  keys: xdr.LedgerKey[]
): Promise<Array<string | null>> {
  const sponsors = new Map<string, string | null>();
  for (let i = 0; i < keys.length; i += RPC_LEDGER_KEY_LIMIT) {
    let response: unknown;
    try {
      response = await server._getLedgerEntries(...keys.slice(i, i + RPC_LEDGER_KEY_LIMIT));
    } catch {
      throw new LiveReadError(LEDGER_SPONSORS_LABEL);
    }
    const entries = isRecord(response) ? response.entries : undefined;
    if (!Array.isArray(entries)) throw new LiveReadError(LEDGER_SPONSORS_LABEL);
    for (const entry of entries) {
      if (!isRecord(entry) || typeof entry.key !== "string") {
        throw new LiveReadError(LEDGER_SPONSORS_LABEL);
      }
      sponsors.set(entry.key, sponsorOf(entry.extXdr));
    }
  }
  return keys.map((key) => {
    const sponsor = sponsors.get(key.toXDR("base64"));
    if (sponsor === undefined) throw new LiveReadError(LEDGER_SPONSORS_LABEL);
    return sponsor;
  });
}
