import { noticeText, type Notice } from "@/lib/i18n/notice";

/** A notice as it reads in English. */
export const en = (notice: Notice): string => noticeText(notice, "en");
