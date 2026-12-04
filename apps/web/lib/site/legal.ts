/** While true, the terms and privacy pages show a draft notice, are `noindex` and stay out of the
 *  sitemap. Cleared by the pull request that publishes the reviewed text. */
export const LEGAL_DRAFT = true;

export const LEGAL_PATHS = ["/terms", "/privacy"] as const;

export type LegalDoc = "terms" | "privacy";

/** The day the current text of both pages was last changed, shown on each. */
export const LEGAL_UPDATED = "2026-12-04";

/** Where questions, data requests and deletion requests about either page go. */
export const CONTACT_EMAIL = "contact@lumenwipe.com";
