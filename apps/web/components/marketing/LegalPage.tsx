import type { Metadata } from "next";
import type { ReactNode } from "react";
import Link from "next/link";
import { Callout } from "@/components/ui/callout";
import { formatDate, formatNumber } from "@/lib/i18n/format";
import type { Locale } from "@/lib/i18n/locale";
import { COMMON } from "@/lib/i18n/messages/common";
import { LEGAL, type LegalBlock, type LegalLinks } from "@/lib/i18n/messages/legal";
import { GITHUB_URL } from "@/lib/site/navigation";
import { CONTACT_EMAIL, LEGAL_DRAFT, LEGAL_UPDATED, type LegalDoc } from "@/lib/site/legal";
import { localeHref, localePath, pageMetadata } from "@/lib/site/pages";
import { SECURITY_POLICY_URL } from "@/lib/site/trust";
import { FORWARD_SHORTFALL_TOLERANCE_STROOPS } from "@/lib/stellar/verify";
import { stroopsToXlm } from "@/lib/utils/amounts";

/** The metadata of the terms or privacy page in `locale`. */
export function legalMetadata(doc: LegalDoc, locale: Locale): Metadata {
  const T = LEGAL[locale][doc];
  return pageMetadata({
    path: localePath(locale, `/${doc}`),
    locale,
    title: T.metadata.title,
    description: T.metadata.description,
  });
}

function ExternalLink({
  href,
  locale,
  children,
}: {
  href: string;
  locale: Locale;
  children: ReactNode;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-accent underline underline-offset-4"
    >
      {children}
      <span className="sr-only">{COMMON[locale].newTab}</span>
    </a>
  );
}

function links(locale: Locale): LegalLinks {
  const text = LEGAL[locale].linkText;
  return {
    terms: (
      <Link
        href={localeHref(locale, "/terms")}
        className="text-accent underline underline-offset-4"
      >
        {text.terms}
      </Link>
    ),
    privacy: (
      <Link
        href={localeHref(locale, "/privacy")}
        className="text-accent underline underline-offset-4"
      >
        {text.privacy}
      </Link>
    ),
    email: (
      <a href={`mailto:${CONTACT_EMAIL}`} className="text-accent underline underline-offset-4">
        {CONTACT_EMAIL}
      </a>
    ),
    stats: (
      <Link
        href={localeHref(locale, "/stats")}
        className="text-accent underline underline-offset-4"
      >
        {text.stats}
      </Link>
    ),
    securityPolicy: (
      <ExternalLink href={SECURITY_POLICY_URL} locale={locale}>
        {text.securityPolicy}
      </ExternalLink>
    ),
    license: (
      <ExternalLink href={`${GITHUB_URL}/blob/main/LICENSE`} locale={locale}>
        {text.license}
      </ExternalLink>
    ),
  };
}

function isList(block: LegalBlock): block is { list: readonly ReactNode[] } {
  return typeof block === "object" && block !== null && "list" in block;
}

/** The terms of use or the privacy policy in `locale`. */
export default function LegalPage({ doc, locale }: { doc: LegalDoc; locale: Locale }) {
  const copy = LEGAL[locale];
  const T = copy[doc];
  const updated = formatDate(locale, `${LEGAL_UPDATED}T12:00:00Z`, {
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
  const facts = {
    forwardTolerance: formatNumber(
      locale,
      Number(stroopsToXlm(FORWARD_SHORTFALL_TOLERANCE_STROOPS))
    ),
  };
  return (
    <article className="mx-auto max-w-3xl px-5 py-20 lg:px-8 lg:py-24">
      <span className="mkt-eyebrow inline-flex items-center gap-2 text-fg-muted">
        <span className="h-px w-5 bg-line-strong" />
        {copy.eyebrow}
      </span>
      <h1 className="mkt-display mt-4 text-4xl font-bold text-white sm:text-5xl">{T.heading}</h1>
      <p className="mt-4 text-sm text-fg-muted">{copy.updated(updated)}</p>
      {LEGAL_DRAFT && (
        <Callout
          tone="warning"
          announce={false}
          title={copy.draft.title}
          className="mt-6"
          data-legal-draft
        >
          {copy.draft.body}
        </Callout>
      )}
      {T.sections(links(locale), facts).map((section) => (
        <section key={section.heading} className="mt-10">
          <h2 className="mkt-display text-2xl font-bold text-white">{section.heading}</h2>
          {section.blocks.map((block, i) =>
            isList(block) ? (
              <ul
                key={i}
                className="mt-3 list-disc space-y-2 pl-5 text-body leading-relaxed text-white/70"
              >
                {block.list.map((item, j) => (
                  <li key={j}>{item}</li>
                ))}
              </ul>
            ) : (
              <p key={i} className="mt-3 text-body leading-relaxed text-white/70">
                {block}
              </p>
            )
          )}
        </section>
      ))}
    </article>
  );
}
