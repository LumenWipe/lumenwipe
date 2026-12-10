"use client";

import { useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  AlertTriangle,
  ArrowLeftRight,
  BookX,
  Database,
  Target,
  GitMerge,
  KeyRound,
  Unlink,
  type LucideIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "@/components/ui/dialog";
import { useLocale } from "@/lib/i18n/locale-context";
import { SHELL, type RiskFeature } from "@/lib/i18n/messages/app/shell";

const STORAGE_KEY = "lumenwipe_risk_accepted";

const CONFIRMED_FEATURES: { icon: LucideIcon; feature: RiskFeature }[] = [
  { icon: GitMerge, feature: "merge" },
  { icon: Unlink, feature: "trustlines" },
  { icon: ArrowLeftRight, feature: "conversion" },
  { icon: BookX, feature: "offers" },
  { icon: Database, feature: "data" },
  { icon: KeyRound, feature: "signers" },
  { icon: Target, feature: "claims" },
];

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
          <div className="flex items-start gap-3 border-b border-white/10 px-5 py-4">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-warning/15 text-warning">
              <AlertTriangle className="h-5 w-5" />
            </div>
            <div>
              <DialogTitle className="text-base font-semibold text-white">{T.title}</DialogTitle>
              <p className="mt-0.5 text-xs text-fg-subtle">{T.subtitle}</p>
            </div>
          </div>

          <DialogBody
            ref={bodyRef}
            className="px-5 py-4 space-y-4 text-sm text-white/65 leading-relaxed"
          >
            <DialogDescription>
              {T.lead} <span className="font-medium text-white/80">{T.permanent}</span>
              {T.rest}
            </DialogDescription>

            <div>
              <p className="text-xs uppercase tracking-wider text-fg-subtle mb-2.5 font-medium">
                {T.confirmed}
              </p>
              <ul className="space-y-2">
                {CONFIRMED_FEATURES.map(({ icon: Icon, feature }) => (
                  <li key={feature} className="flex items-center gap-2.5">
                    <Icon className="h-4 w-4 text-accent shrink-0" />
                    <span className="text-white/75">{T.features[feature]}</span>
                  </li>
                ))}
              </ul>
            </div>

            <p className="text-xs text-fg-subtle">{T.defi}</p>
          </DialogBody>

          <DialogFooter className="block border-t border-white/10 px-5 py-4">
            <Button onClick={handleAccept} className="w-full">
              {T.accept}
            </Button>
            <p className="mt-2.5 text-center text-caption text-fg-subtle">{T.oncePerSession}</p>
          </DialogFooter>
        </Dialog>
      )}
    </>
  );
}
