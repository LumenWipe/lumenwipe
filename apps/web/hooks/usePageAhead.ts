"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

type PrefetchOptions = NonNullable<Parameters<ReturnType<typeof useRouter>["prefetch"]>[1]>;

/** A plain prefetch of a page rendered per request stops at its loading state, without its code. */
export const WHOLE_PAGE = { kind: "full" } as PrefetchOptions;

/** Loads the page at `path` while the visitor is still on the one before it; null loads none. */
export function usePageAhead(path: string | null): void {
  const router = useRouter();
  useEffect(() => {
    if (path !== null) router.prefetch(path, WHOLE_PAGE);
  }, [router, path]);
}
