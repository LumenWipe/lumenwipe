"use client";

import { cn } from "@/lib/utils/cn";
import { LOCALE_NAMES, LOCALE_TAGS, LOCALES } from "@/lib/i18n/locale";
import { useChooseLocale, useLocale } from "@/lib/i18n/locale-context";
import { SHELL } from "@/lib/i18n/messages/app/shell";

/**
 * The close app's language switch. It changes the language in place, with nothing reloaded and
 * nothing the close holds lost, and the choice is kept in this browser for the next visit.
 */
export default function AppLanguageSwitch() {
  const locale = useLocale();
  const choose = useChooseLocale();
  if (choose === null) return null;
  return (
    <div
      role="group"
      aria-label={SHELL[locale].nav.language}
      className="flex items-center gap-0.5 rounded-lg border border-white/10 bg-white/[0.03] p-0.5 text-xs"
    >
      {LOCALES.map((option) => (
        <button
          key={option}
          type="button"
          lang={LOCALE_TAGS[option].html}
          aria-pressed={option === locale}
          onClick={() => {
            if (option !== locale) choose(option);
          }}
          className={cn(
            "rounded-md px-1.5 py-1 font-medium uppercase transition-colors sm:px-2",
            option === locale ? "bg-white/10 text-white" : "text-fg-muted hover:text-white"
          )}
        >
          {/* The code is what shows; the language's own name is what is read out. */}
          <span aria-hidden="true">{option}</span>
          <span className="sr-only">{LOCALE_NAMES[option]}</span>
        </button>
      ))}
    </div>
  );
}
