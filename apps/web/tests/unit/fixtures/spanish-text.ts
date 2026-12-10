// Words that only English copy carries. The fixtures that use this hold no text of their own, so
// any of these in a Spanish render is a string that was not moved to the dictionary. Protocol terms
// the Spanish copy keeps in English (docs/contributing/localization.mdx) are taken out first.
export const ENGLISH =
  /\b(?:the|and|your|will|this|with|from|that|cannot|account|balance|before)\b/i;
const KEPT_IN_ENGLISH = /\b(?:relay account|account merge)\b/gi;

/** Everything a reader sees or hears on the page: its text, labels, placeholders and titles. What
 *  the reader typed or pasted into a text area is theirs, not the page's copy. */
export function shownText(): string {
  const page = document.body.cloneNode(true) as HTMLElement;
  for (const area of page.querySelectorAll("textarea")) area.textContent = "";
  const attributes = [...document.body.querySelectorAll("[aria-label], [placeholder], [title]")]
    .flatMap((el) => ["aria-label", "placeholder", "title"].map((a) => el.getAttribute(a)))
    .filter((value): value is string => value !== null);
  return [page.textContent ?? "", ...attributes].join("\n").replace(KEPT_IN_ENGLISH, "");
}
