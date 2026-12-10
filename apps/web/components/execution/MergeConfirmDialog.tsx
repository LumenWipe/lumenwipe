"use client";

import { AlertTriangle } from "lucide-react";
import type { MergeConfirmation } from "@/hooks/useCloseExecution";
import { Button } from "@/components/ui/button";
import { CloseTargets } from "@/components/ui/close-targets";
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "@/components/ui/dialog";
import { useLocale } from "@/lib/i18n/locale-context";
import { EXECUTE } from "@/lib/i18n/messages/app/execute";

interface MergeConfirmDialogProps {
  confirmation: MergeConfirmation;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * The one deliberate step before the transaction that merges the account is signed. Focus opens on
 * the dialog itself and nothing in it is a form, so Enter or Space alone confirms nothing: only a
 * press on the close button does. Escape and the scrim cancel.
 */
export default function MergeConfirmDialog({
  confirmation,
  onConfirm,
  onCancel,
}: MergeConfirmDialogProps) {
  const T = EXECUTE[useLocale()].mergeConfirm;
  return (
    <Dialog onClose={onCancel}>
      <div className="flex items-start gap-3 border-b border-white/10 p-5">
        <AlertTriangle aria-hidden className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
        <div className="space-y-1">
          <DialogTitle className="text-lg font-semibold text-fg">{T.title}</DialogTitle>
          <DialogDescription className="text-sm text-fg-muted">{T.body}</DialogDescription>
        </div>
      </div>
      <DialogBody className="space-y-3 p-5">
        <CloseTargets
          source={confirmation.account}
          destination={confirmation.destination}
          destinationHeading={T.sendingTo}
          memo={confirmation.memo}
        />
        <p className="text-sm text-fg-muted">{T.check}</p>
      </DialogBody>
      <DialogFooter className="justify-between border-t border-white/10 p-5">
        <Button type="button" variant="secondary" onClick={onCancel}>
          {T.cancel}
        </Button>
        <Button type="button" variant="danger" onClick={onConfirm} data-testid="merge-confirm">
          {confirmation.action === "send" ? T.confirmSend : T.confirm}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
