"use client";

import ApiKeysPanel, { API_DOCS_URL, QUICKSTART_URL } from "./ApiKeysPanel";
import PollarOption from "./PollarOption";
import { useLocale } from "@/lib/i18n/locale-context";
import { API_KEYS } from "@/lib/i18n/messages/app/api-keys";

const POLLAR_CONFIGURED = !!process.env.NEXT_PUBLIC_POLLAR_PUBLISHABLE_KEY;

export default function ApiKeysClient() {
  const T = API_KEYS[useLocale()].page;
  return (
    <div className="mx-auto max-w-3xl px-5 pb-24 pt-12 lg:px-8">
      <span className="mkt-eyebrow inline-flex items-center gap-2 text-fg-muted">
        <span className="h-px w-6 bg-line-strong" />
        {T.eyebrow}
      </span>
      <h1 className="mkt-display mt-3 text-3xl font-bold text-white sm:text-4xl">{T.title}</h1>
      <p className="mt-3 max-w-xl text-sm leading-relaxed text-white/65">
        {T.introLead}{" "}
        <a className="underline" href={QUICKSTART_URL}>
          {T.quickstart}
        </a>{" "}
        {T.introOr}{" "}
        <a className="underline" href={API_DOCS_URL}>
          {T.apiReference}
        </a>
        {T.end}
      </p>

      <div className="mt-8">
        <ApiKeysPanel pollar={POLLAR_CONFIGURED ? PollarOption : undefined} />
      </div>
    </div>
  );
}
