"use client";

import { useCallback, useEffect, useState } from "react";
import { findResumableSession } from "@/lib/session/recovery";
import type { SessionRecord } from "@/types/session";
import type { Network } from "@/config/networks";

export function useSessionRecovery(network: Network) {
  const [session, setSession] = useState<SessionRecord | null>(null);
  const [checked, setChecked] = useState(false);
  // The saved closes could not be read at all, so none listed does not mean none started.
  const [unreadable, setUnreadable] = useState(false);

  const reload = useCallback(
    () =>
      findResumableSession(network)
        .then((read) => {
          setSession(read.kind === "found" ? read.session : null);
          setUnreadable(read.kind === "failed");
          setChecked(true);
        })
        .catch((err) => {
          console.error("[session] recovery failed:", err);
          setChecked(true);
        }),
    [network]
  );

  useEffect(() => {
    void reload();
  }, [reload]);

  return { session, checked, unreadable, clearSession: () => setSession(null), reload };
}
