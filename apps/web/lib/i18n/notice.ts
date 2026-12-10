import type { Locale } from "@/lib/i18n/locale";
import { NOTICES, type NoticeCopy } from "@/lib/i18n/messages/app/notices";

export type NoticeKey = keyof NoticeCopy;

/** A notice named by its key, with the values its sentence needs. */
export type KeyedNotice = {
  [K in NoticeKey]: NoticeCopy[K] extends (params: infer P) => string
    ? { key: K; params: P }
    : { key: K };
}[NoticeKey];

/**
 * A notice kept in the store until it is shown. A keyed one is worded in the reader's language when
 * it is rendered, so a change of language never leaves it in the old one. `text` is a sentence that
 * arrived already worded by the API. `parts` are whole sentences, worded one by one and joined.
 */
export type Notice = KeyedNotice | { text: string } | { parts: readonly Notice[] };

export function noticeText(notice: Notice, locale: Locale): string {
  if ("text" in notice) return notice.text;
  if ("parts" in notice) return notice.parts.map((part) => noticeText(part, locale)).join(" ");
  const entry = NOTICES[locale][notice.key] as string | ((params: unknown) => string);
  return typeof entry === "function"
    ? entry("params" in notice ? notice.params : undefined)
    : entry;
}

/** A message already worded in the reader's language (dictionary copy or the API's own), or a
 *  notice, worded when it is shown. */
export type Shown = Notice | string;

export function shownText(value: Shown, locale: Locale): string {
  return typeof value === "string" ? value : noticeText(value, locale);
}
