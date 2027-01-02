"use client";

import { use, useCallback, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import dynamic from "next/dynamic";
import StatusMessage from "@/components/a11y/StatusMessage";
import { AlertTriangle, ArrowLeft, ShieldCheck, Search } from "lucide-react";
import { coverageNote, unconfirmedSources } from "@/lib/allowances/empty-result";
import type { Network } from "@/config/networks";
import type { Allowance, AllowancesResult } from "@/types/allowance";
import { useDemolishStore } from "@/store/demolish";
import { couldBeSecretKey, isValidGAddress } from "@/lib/utils/validation";
import { apiErrorText, readApiError, toUserMessage } from "@/lib/utils/user-error";
import AllowanceRow from "@/components/allowances/AllowanceRow";
import { AddressField } from "@/components/ui/address-field";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { Card } from "@/components/ui/card";
import { useLocale } from "@/lib/i18n/locale-context";
import { noticeText, type Notice } from "@/lib/i18n/notice";
import { ALLOWANCES } from "@/lib/i18n/messages/app/allowances";
import { appLocaleHeaders } from "@/lib/i18n/app-locale";

const RevokeAllowanceModal = dynamic(() => import("@/components/allowances/RevokeAllowanceModal"), {
  ssr: false,
});

/**
 * The allowance inspector (#163, architecture.md §12): a standalone security utility, reachable
 * on its own without starting a close. Independent of `useDemolishStore`'s close-flow state
 * beyond an optional prefill - nothing here writes to it.
 */
export default function AllowancesPage({ params }: { params: Promise<{ network: Network }> }) {
  const { network } = use(params);
  const router = useRouter();
  const searchParams = useSearchParams();
  const storedSource = useDemolishStore((s) => s.sourceAddress);

  // A link can carry anything; a secret seed in it is not put in the field.
  const [input, setInput] = useState(() => {
    const prefill = (searchParams.get("address") ?? storedSource ?? "").trim();
    return couldBeSecretKey(prefill) ? "" : prefill;
  });
  const [address, setAddress] = useState<string | null>(null);
  const [result, setResult] = useState<AllowancesResult | null>(null);
  // Which sources, if any, did not cover everything they look at. Read once here so the empty
  // state and the warnings line below it cannot disagree about whether the answer is complete.
  const unconfirmed = result ? unconfirmedSources(result.coverage) : [];
  // How far the speculative known-contract sweep got. A footnote beside a clean result, never an
  // alarm: that sweep is bounded by design and is essentially always partial.
  const note = result ? coverageNote(result.coverage) : null;
  const [loading, setLoading] = useState(false);
  const locale = useLocale();
  const A = ALLOWANCES[locale];
  const T = A.page;
  const sourceNames = unconfirmed.map(
    (source) => (A.sources as Partial<Record<string, string>>)[source] ?? A.otherSource(source)
  );
  const [error, setError] = useState<Notice | null>(null);
  const [revoking, setRevoking] = useState<Allowance | null>(null);

  const status = loading
    ? T.lookingUp
    : error || !result
      ? ""
      : result.allowances.length > 0
        ? T.found(result.allowances.length)
        : unconfirmed.length > 0
          ? T.unconfirmed
          : T.none;

  const lookup = useCallback(
    async (addr: string) => {
      if (!isValidGAddress(addr)) {
        setError({ key: "allowancesAddressInvalid" });
        return;
      }
      setLoading(true);
      setError(null);
      try {
        const res = await fetch(`/api/${network}/allowances/${addr}`, {
          headers: appLocaleHeaders(),
        });
        if (res.status === 429) {
          setError(toUserMessage(await readApiError(res)));
          setResult(null);
          return;
        }
        const data = await res.json();
        if (!res.ok) {
          setError(apiErrorText(data, { key: "allowancesReadFailed" }));
          setResult(null);
          return;
        }
        setResult(data as AllowancesResult);
        setAddress(addr);
        router.replace(`/${network}/allowances?address=${encodeURIComponent(addr)}`);
      } catch {
        setError({ key: "allowancesOffline" });
        setResult(null);
      } finally {
        setLoading(false);
      }
    },
    [network, router]
  );

  // Auto-run once for a URL- or store-prefilled address, so a link (or arriving from the close
  // flow's account entry) lands on results directly instead of an empty form.
  useEffect(() => {
    const initial = searchParams.get("address") ?? storedSource;
    if (initial && isValidGAddress(initial)) void lookup(initial);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function handleRevoked(revoked: Allowance) {
    setResult((prev) =>
      prev
        ? {
            ...prev,
            allowances: prev.allowances.filter(
              (a) => !(a.token === revoked.token && a.spender === revoked.spender)
            ),
          }
        : prev
    );
  }

  return (
    <div className="max-w-2xl mx-auto px-4 py-8">
      <div className="flex items-center gap-2 mb-6">
        <Button asChild variant="ghost" size="icon">
          <Link href={`/${network}`} aria-label={T.back}>
            <ArrowLeft className="h-4 w-4" />
          </Link>
        </Button>
        <h1 className="mkt-display text-xl font-bold text-white">{T.title}</h1>
      </div>

      <Card className="mb-6 p-5">
        <p className="text-sm text-white/60 leading-relaxed mb-4">{T.intro}</p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void lookup(input.trim());
          }}
          className="flex flex-col gap-2 sm:flex-row sm:items-start"
        >
          <div className="min-w-0 flex-1">
            <AddressField
              label={T.field}
              hideLabel
              value={input}
              onChange={setInput}
              placeholder={T.placeholder}
            />
          </div>
          <Button
            type="submit"
            disabled={loading}
            loading={loading}
            icon={<Search className="h-4 w-4" />}
          >
            {T.inspect}
          </Button>
        </form>
      </Card>

      <StatusMessage message={status} />

      {error && (
        <Callout tone="danger" icon={<AlertTriangle className="h-4 w-4" />} className="mb-4">
          {noticeText(error, locale)}
        </Callout>
      )}

      {result && address && (
        <div aria-busy={loading} className="space-y-3">
          {result.allowances.length === 0 ? (
            unconfirmed.length > 0 ? (
              // An empty list only means "none" when every source ran to completion. A scan that
              // failed, was skipped, or stopped short also returns nothing, and rendering that as
              // the green shield would be this page making a safety claim it did not verify.
              <Card className="p-8 text-center">
                <AlertTriangle className="h-8 w-8 text-warning mx-auto mb-2" />
                <p className="text-sm font-medium text-white">{T.unconfirmed}</p>
                <p className="mt-1 text-xs text-fg-subtle">{T.unconfirmedBody(sourceNames)}</p>
              </Card>
            ) : (
              <Card className="p-8 text-center">
                <ShieldCheck className="h-8 w-8 text-success mx-auto mb-2" />
                <p className="text-sm font-medium text-white">{T.none}</p>
                <p className="mt-1 text-xs text-fg-subtle">{T.noneBody}</p>
                {note && <p className="mt-2 text-caption text-fg-subtle">{note}.</p>}
              </Card>
            )
          ) : (
            result.allowances.map((a) => (
              <AllowanceRow key={`${a.token}:${a.spender}`} allowance={a} onRevoke={setRevoking} />
            ))
          )}

          {/* The panel above already names every source that fell short, so repeating the
              warnings underneath it would say the same thing twice in different words. */}
          {result.warnings.length > 0 && unconfirmed.length === 0 && (
            <p className="flex items-start gap-1.5 text-xs text-fg-subtle">
              <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
              {result.warnings.map((w) => w.message).join(" ")}
            </p>
          )}
        </div>
      )}

      {revoking && address && (
        <RevokeAllowanceModal
          network={network}
          owner={address}
          allowance={revoking}
          onClose={() => setRevoking(null)}
          // Deliberately does not also close the modal: it shows its own "Allowance
          // revoked" confirmation and closes itself (via onClose) when the user clicks
          // Done, so the success state is actually seen rather than flashing by.
          onRevoked={handleRevoked}
        />
      )}
    </div>
  );
}
