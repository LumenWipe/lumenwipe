import type { Locale } from "@/lib/i18n/locale";
import { RECEIPT } from "@/lib/i18n/messages/app/receipt";
import { EARLIER_STEP_LABELS_EN, STEP_LABELS } from "@/lib/i18n/messages/app/steps";
import { describePositionLine } from "@/lib/plan/describe-position";
import { labelForTx } from "@/lib/utils/txLedger";
import type { ReceiptGroup, ReceiptGroupKey, ReceiptTransaction } from "@/types/history";
import type { AssetDisposition, StepType } from "@/types/plan";

/** What a group shows, worded for one language. */
export type ReceiptGroupText = Omit<ReceiptGroup, "key">;

function dispositionLabel(
  locale: Locale,
  disposition: AssetDisposition | null,
  destination: string | null
): string {
  const T = RECEIPT[locale].groups.assets;
  switch (disposition) {
    case "issuer":
      return T.issuer;
    case "convert":
      return T.convert;
    case "transfer":
      return destination ? T.transfer(destination) : T.transferUnknown;
    case "leave":
      return T.leave;
    default:
      return T.resolved;
  }
}

/** A group worded from its key. */
export function describeReceiptGroup(key: ReceiptGroupKey, locale: Locale): ReceiptGroupText {
  const T = RECEIPT[locale].groups;
  switch (key.type) {
    case "EXIT_POSITIONS":
      return {
        type: key.type,
        title: T.positions.title,
        summary: T.positions.summary(key.positions.length, key.pools),
        items: key.positions.map((p) => ({
          text: describePositionLine(p.line, locale),
          detail: p.contract ?? undefined,
        })),
      };
    case "NORMALIZE_SIGNERS":
      return {
        type: key.type,
        title: T.signers.title,
        summary: T.signers.summary(key.signers.length),
        items: key.signers.map((s) => ({
          text: s.key,
          detail: T.signers.weight(s.weight),
          mono: true,
        })),
      };
    case "REMOVE_DATA_ENTRIES":
      return {
        type: key.type,
        title: T.data.title,
        summary: T.data.summary(key.names.length),
        items: key.names.map((name) => ({ text: name, mono: true })),
      };
    case "CANCEL_OFFERS":
      return {
        type: key.type,
        title: T.offers.title,
        summary: T.offers.summary(key.offers.length),
        items: key.offers.map((o) => ({ text: `${o.amount} ${o.selling} → ${o.buying}` })),
      };
    case "CLAIM_BALANCES":
      return {
        type: key.type,
        title: T.claims.title,
        summary: T.claims.summary(key.balances.length),
        items: key.balances.map((b) => ({ text: `${b.amount} ${b.code}` })),
      };
    case "HANDLE_ASSETS":
      return {
        type: key.type,
        title: T.assets.title,
        summary: T.assets.summary(key.assets.length),
        items: key.assets.map((a) => ({
          text: `${a.code} → ${dispositionLabel(locale, a.disposition, a.destination)}`,
        })),
      };
    case "REMOVE_TRUSTLINES":
      return {
        type: key.type,
        title: T.trustlines.title,
        summary: T.trustlines.summary(key.codes.length),
        items: key.codes.map((code) => ({ text: code })),
      };
    case "MERGE":
      return {
        type: key.type,
        title: T.merge.title,
        summary: key.destination
          ? key.relay
            ? T.merge.viaRelay(key.destination)
            : T.merge.direct(key.destination)
          : T.merge.unknown,
        items: key.destination
          ? [{ text: key.destination, detail: T.merge.destination, mono: true }]
          : [],
        note: key.relay ? T.merge.relayNote : T.merge.directNote,
      };
    default:
      throw new Error("Unknown receipt group key.");
  }
}

/** A group as the receipt shows it to a reader of `locale`. One saved before groups carried a
 *  key, or with a key this version cannot read (a record can be edited by hand), shows the
 *  English it was saved with. */
export function receiptGroupView(group: ReceiptGroup, locale: Locale): ReceiptGroupText {
  if (group.key) {
    try {
      return describeReceiptGroup(group.key, locale);
    } catch {
      // Falls through to the text the receipt was saved with.
    }
  }
  const { key: _key, ...text } = group;
  return text;
}

const STEP_TYPES = new Set(Object.keys(STEP_LABELS.en));

function isStepType(type: unknown): type is StepType {
  return typeof type === "string" && STEP_TYPES.has(type);
}

/** What a confirmed transaction did, as the receipt labels it for a reader of `locale`. Only a
 *  label written from the step types, now or with their earlier names, is worded again: one saved in another form, such as a step's own
 *  title in a receipt from before the record carried a version, is shown as it was saved. */
export function transactionLabel(tx: ReceiptTransaction, locale: Locale): string {
  const types: unknown = tx.stepTypes;
  if (!Array.isArray(types) || types.length === 0 || !types.every(isStepType)) return tx.label;
  const entry = { txHash: tx.txHash, stepTypes: types, stepTitles: tx.stepTitles };
  const written =
    tx.label === labelForTx(entry, "en") ||
    tx.label === labelForTx(entry, "en", EARLIER_STEP_LABELS_EN);
  return written ? labelForTx(entry, locale) : tx.label;
}
