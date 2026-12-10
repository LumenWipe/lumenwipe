"use client";

import { useEffect } from "react";
import { useLocale } from "@/lib/i18n/locale-context";
import { PAGE_TITLES, type AppPage } from "@/lib/i18n/messages/app/titles";
import { SITE_NAME } from "@/lib/site/pages";

/** Keeps the tab's title in the language the app shows. The server titles the page in the
 *  browser's language, and may title it again after a navigation; this one wins each time. */
export default function PageTitle({ page }: { page: AppPage }) {
  const locale = useLocale();
  useEffect(() => {
    const title = `${PAGE_TITLES[locale][page]} | ${SITE_NAME}`;
    const apply = (): void => {
      if (document.title !== title) document.title = title;
    };
    apply();
    const observer = new MutationObserver(apply);
    observer.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [locale, page]);
  return null;
}
