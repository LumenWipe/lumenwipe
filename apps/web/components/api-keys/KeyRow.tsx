"use client";

import { RefreshCw, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { KeyListEntry } from "@/lib/integrator/client";
import { useLocale } from "@/lib/i18n/locale-context";
import { API_KEYS, type KeyScope } from "@/lib/i18n/messages/app/api-keys";

export function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** A key limited to every network the API knows is shown as unscoped. */
export function scopeOf(networks: readonly string[] | null | undefined): KeyScope {
  const scoped = new Set(networks ?? []);
  if (scoped.size === 1 && scoped.has("mainnet")) return "mainnet";
  if (scoped.size === 1 && scoped.has("testnet")) return "testnet";
  return "all";
}

export interface KeyRowProps {
  record: KeyListEntry;
  busy: boolean;
  confirming: boolean;
  onAskConfirm: () => void;
  onCancel: () => void;
  onRotate: () => void;
  onRevoke: () => void;
}

export default function KeyRow(props: KeyRowProps) {
  const { record, busy, confirming } = props;
  const copy = API_KEYS[useLocale()];
  const T = copy.row;
  const name = record.label || T.untitled;
  const created = formatDate(record.createdAt);
  // Two untitled keys read the same, so the button names the date and the id's start too.
  const manageName = T.manageLabel(name, created, record.id.slice(0, 8));
  const usage = record.usage;
  return (
    <li className="flex flex-wrap items-start justify-between gap-3 py-3">
      <div className="min-w-0 space-y-1 text-xs">
        <p className="flex flex-wrap items-center gap-2">
          <span className="break-all text-sm font-medium text-fg">{name}</span>
          <Badge>{copy.form.scopes[scopeOf(record.networks)]}</Badge>
        </p>
        <p className="text-fg-subtle">
          {T.created(created)}{" "}
          {record.lastUsedAt ? (
            <>
              {T.lastUsed}{" "}
              <time dateTime={record.lastUsedAt}>{formatDateTime(record.lastUsedAt)}</time>
            </>
          ) : (
            T.neverUsed
          )}
        </p>
        <p className="text-fg-muted">
          {usage
            ? T.usage(usage.today, usage.last30Days, usage.rateLimitedLast30Days)
            : T.usageUnavailable}
        </p>
      </div>
      {confirming ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="text-fg-muted">{T.confirm}</span>
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            icon={<RefreshCw aria-hidden="true" className="h-3.5 w-3.5" />}
            onClick={props.onRotate}
          >
            {T.rotate}
          </Button>
          <Button
            variant="danger"
            size="sm"
            disabled={busy}
            icon={<Trash2 aria-hidden="true" className="h-3.5 w-3.5" />}
            onClick={props.onRevoke}
          >
            {T.revoke}
          </Button>
          <Button variant="ghost" size="sm" onClick={props.onCancel}>
            {T.cancel}
          </Button>
        </div>
      ) : (
        <Button
          variant="secondary"
          size="sm"
          disabled={busy}
          aria-label={manageName}
          onClick={props.onAskConfirm}
        >
          {T.manage}
        </Button>
      )}
    </li>
  );
}
