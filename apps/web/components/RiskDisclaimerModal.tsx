"use client";

import { useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "@/components/ui/dialog";
import { useLocale } from "@/lib/i18n/locale-context";
import { SHELL } from "@/lib/i18n/messages/app/shell";

const STORAGE_KEY = "lumenwipe_risk_accepted";

type Decision = "unknown" | "pending" | "accepted";

function subscribeToNothing(): () => void {
  return () => {};
}

function readStoredDecision(): Decision {
  try {
    return window.sessionStorage.getItem(STORAGE_KEY) ? "accepted" : "pending";
  } catch {
    return "pending";
  }
}

function readServerDecision(): Decision {
  return "unknown";
}

function rememberAcceptance(): void {
  try {
    window.sessionStorage.setItem(STORAGE_KEY, "1");
  } catch {
    // Unavailable storage only means the notice shows again after a reload.
  }
}

/** Keeps `children` inert, from the server's HTML on, until the notice is known to be accepted. */
export default function RiskDisclaimerModal({ children }: { children: ReactNode }) {
  const T = SHELL[useLocale()].risk;
  const stored = useSyncExternalStore(subscribeToNothing, readStoredDecision, readServerDecision);
  const [acceptedNow, setAcceptedNow] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const decision = acceptedNow ? "accepted" : stored;

  function handleAccept() {
    rememberAcceptance();
    setAcceptedNow(true);
  }

  return (
    <>
      <div className="contents" inert={decision !== "accepted"}>
        {children}
      </div>
      {decision === "pending" && (
        <Dialog dismissible={false} initialFocusRef={bodyRef}>
          <DialogTitle className="mkt-display px-6 pt-6 text-2xl font-extrabold tracking-tight text-white">
            {T.title}
          </DialogTitle>
          <DialogBody ref={bodyRef} className="space-y-3 px-6 pt-3 pb-2 text-base leading-relaxed">
            <DialogDescription className="text-fg-muted">
              <span className="font-semibold text-white">{T.permanent}</span> {T.rest}
            </DialogDescription>
            <details className="group">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-3 py-2 font-semibold text-accent [&::-webkit-details-marker]:hidden">
                {T.whatWorks}
                <ChevronRight
                  aria-hidden="true"
                  className="h-5 w-5 shrink-0 transition-transform group-open:rotate-90 motion-reduce:transition-none"
                />
              </summary>
              <ul className="mt-1 list-disc space-y-1.5 pl-5 text-white/85">
                {T.works.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
              <p className="mt-3 text-sm text-fg-muted">{T.blockers}</p>
            </details>
          </DialogBody>

          <DialogFooter className="block px-6 pt-2 pb-6">
            <Button onClick={handleAccept} className="w-full">
              {T.accept}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
    </>
  );
}
