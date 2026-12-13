import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { GithubIcon } from "@/components/icons/GithubIcon";
import { APP_HREF, DOCS_URL, GITHUB_URL, siteLinks, type SiteLink } from "@/lib/site/navigation";
import { appHref, type Locale } from "@/lib/i18n/locale";
import { FOOTER } from "@/lib/i18n/messages/footer";
import { commitUrl, deployedCommit, shortCommit } from "@/lib/site/build-info";
import { localeHref, SPANISH_PAGES, type SpanishPage } from "@/lib/site/pages";
import { statusPageUrl } from "@/lib/status/source";
import LanguageSwitch from "./LanguageSwitch";
import Logo from "./Logo";

function columns(
  locale: Locale,
  pages: readonly SpanishPage[]
): { title: string; links: readonly SiteLink[] }[] {
  const T = FOOTER[locale];
  const L = T.links;
  const links = siteLinks(locale);
  const status = statusPageUrl();
  return [
    {
      title: T.columns.product,
      links: [
        { label: L.openApp, href: appHref(locale, APP_HREF) },
        { label: L.testnet, href: appHref(locale, "/testnet") },
        ...links.primary.filter((l) => l.href !== "/content"),
        { label: L.faq, href: localeHref(locale, "/faq") },
        { label: L.stats, href: "/stats" },
        { label: L.registry, href: "/registry" },
      ],
    },
    {
      title: T.columns.guides,
      links: [
        { label: L.guidesAndVideos, href: "/content" },
        { label: L.blog, href: localeHref(locale, "/blog") },
      ],
    },
    {
      title: T.columns.developers,
      links: [
        ...links.developer,
        { label: L.architecture, href: `${DOCS_URL}/architecture`, external: true },
      ],
    },
    {
      title: T.columns.openSource,
      links: [
        { label: L.securityPolicy, href: `${GITHUB_URL}/blob/main/SECURITY.md`, external: true },
        { label: L.securityReports, href: localeHref(locale, "/security/reports", pages) },
        ...(status ? [{ label: L.statusPage, href: status, external: true }] : []),
        { label: L.contributing, href: `${GITHUB_URL}/blob/main/CONTRIBUTING.md`, external: true },
        { label: L.license, href: `${GITHUB_URL}/blob/main/LICENSE`, external: true },
      ],
    },
  ];
}

export default function MarketingFooter({
  locale,
  pages = SPANISH_PAGES,
}: {
  locale: Locale;
  pages?: readonly SpanishPage[];
}) {
  const T = FOOTER[locale];
  const commit = deployedCommit();
  return (
    <footer className="relative border-t border-white/10 bg-canvas">
      <div className="mx-auto max-w-6xl px-5 py-14 lg:px-8">
        <div className="grid grid-cols-1 gap-10 sm:grid-cols-2 md:grid-cols-[1.4fr_1fr_1fr_1fr_1fr]">
          <div>
            <Logo />
            <p className="mt-4 max-w-xs text-sm leading-relaxed text-fg-muted">{T.tagline}</p>
            <div className="mt-5 flex items-center gap-2">
              <a
                href={GITHUB_URL}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={T.githubLabel}
                className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-white/10 text-fg-muted transition-colors hover:border-white/20 hover:text-white"
              >
                <GithubIcon className="h-4 w-4" />
              </a>
              <LanguageSwitch locale={locale} pages={pages} className="text-sm" />
            </div>
          </div>

          {columns(locale, pages).map((col) => (
            <div key={col.title}>
              <p className="mkt-eyebrow text-fg-muted">{col.title}</p>
              <ul className="mt-4 space-y-2.5">
                {col.links.map((l) => (
                  <li key={l.label}>
                    <Link
                      href={l.href}
                      target={l.external ? "_blank" : undefined}
                      rel={l.external ? "noopener noreferrer" : undefined}
                      className="group inline-flex items-center gap-1 text-sm text-fg-muted transition-colors hover:text-white"
                    >
                      {l.label}
                      {l.external && (
                        <ArrowUpRight className="h-3 w-3 opacity-0 transition-opacity group-hover:opacity-50" />
                      )}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>

        <div className="mt-12 flex flex-col items-start justify-between gap-3 border-t border-white/8 pt-6 text-xs text-fg-muted sm:flex-row sm:items-center">
          <p>
            {T.copyright(new Date().getUTCFullYear())}
            {" · "}
            <Link
              href={localeHref(locale, "/terms", pages)}
              className="underline underline-offset-2 transition-colors hover:text-white"
            >
              {T.links.terms}
            </Link>
            {" · "}
            <Link
              href={localeHref(locale, "/privacy", pages)}
              className="underline underline-offset-2 transition-colors hover:text-white"
            >
              {T.links.privacy}
            </Link>
          </p>
          <p className="mkt-mono">
            {T.promise}
            {commit && (
              <>
                {" · "}
                {T.buildLabel}{" "}
                <a
                  href={commitUrl(commit)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline underline-offset-2 transition-colors hover:text-white"
                >
                  {shortCommit(commit)}
                </a>
              </>
            )}
          </p>
        </div>
      </div>
    </footer>
  );
}
