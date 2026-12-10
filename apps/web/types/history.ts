import type { Network } from "@/config/networks";
import type { Locale } from "@/lib/i18n/locale";
import type { SessionRecord } from "@/types/session";
import type { AssetDisposition } from "@/types/plan";
import type { PositionLine } from "@/lib/plan/describe-position";

/** Closed when the merge confirmed; incomplete when some steps confirmed but the merge did not. */
export type ReceiptOutcome = "closed" | "incomplete";

/** One line of a "what was done" group, as the receipt shows it. */
export interface ReceiptItem {
  text: string;
  detail?: string;
  /** The text is an address or a key, shown in the monospace face. */
  mono?: boolean;
}

/**
 * What a "what was done" group says, as the values it shows, so it is worded in the reader's
 * language when the receipt is shown. It holds nothing the group's English text does not already
 * show: addresses are kept in the short form the group shows them in.
 */
export type ReceiptGroupKey =
  | {
      type: "EXIT_POSITIONS";
      pools: number;
      /** Each exited position's line, and its contract's short address when the line names no
       *  pool of its own. */
      positions: { line: PositionLine; contract: string | null }[];
    }
  | { type: "NORMALIZE_SIGNERS"; signers: { key: string; weight: number }[] }
  | { type: "REMOVE_DATA_ENTRIES"; names: string[] }
  | { type: "CANCEL_OFFERS"; offers: { amount: string; selling: string; buying: string }[] }
  | { type: "CLAIM_BALANCES"; balances: { amount: string; code: string }[] }
  | {
      type: "HANDLE_ASSETS";
      assets: { code: string; disposition: AssetDisposition | null; destination: string | null }[];
    }
  | { type: "REMOVE_TRUSTLINES"; codes: string[] }
  | { type: "MERGE"; destination: string | null; relay: boolean };

/** One "what was done" group of the receipt, as plain data. The text is English; `key`, absent
 *  from a receipt saved before it existed, words it again in the reader's language. */
export interface ReceiptGroup {
  type: string;
  title: string;
  summary: string;
  items: ReceiptItem[];
  note?: string;
  key?: ReceiptGroupKey;
}

/** One confirmed transaction and the phases it carried out. */
export interface ReceiptTransaction {
  txHash: string;
  label: string;
  stepTypes: string[];
  stepTitles: string[];
}

/** The memo the close was sent with: `text` is null when it had none. */
export interface ReceiptMemo {
  text: string | null;
  type: SessionRecord["memoType"];
}

/**
 * The receipt of a close, kept in this browser's history. It shares the saved close's version
 * field and constant. A field that is null was not recorded: an entry written before it existed,
 * or an amount not looked up yet. Never a secret, a signed envelope or an unsigned transaction.
 */
export interface ReceiptRecord extends Pick<
  SessionRecord,
  "version" | "id" | "network" | "sourceAddress" | "destinationAddress" | "mediatorRequired"
> {
  outcome: ReceiptOutcome;
  /** UTC, ISO 8601. */
  completedAt: string;
  memo: ReceiptMemo | null;
  transactions: ReceiptTransaction[];
  /** The language the transactions' `stepTitles` are in: the API's words for the plan, asked for
   *  in the language the app showed. English for a receipt saved before it was recorded. */
  titlesLocale: Locale;
  groups: ReceiptGroup[] | null;
  /** The network fees of the confirmed transactions. */
  feeLumens: string | null;
  /** The XLM delivered at the destination, read from the confirmed result. */
  receivedLumens: string | null;
}

/** A history entry as written before the record carried a version. */
export interface LegacyHistoryEntry {
  id: string;
  network: Network;
  sourceAddress: string;
  destinationAddress: string;
  completedAt: string;
  txReceipts: { type: string; title: string; txHash: string }[];
  totalFeeLumens: string;
  usedMediator: boolean;
}
