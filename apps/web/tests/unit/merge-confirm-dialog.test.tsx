import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { Keypair } from "@stellar/stellar-sdk";
import MergeConfirmDialog from "@/components/execution/MergeConfirmDialog";
import type { MergeConfirmation } from "@/lib/execution/merge-confirmation";
import type { Locale } from "@/lib/i18n/locale";
import { LocaleProvider } from "@/lib/i18n/locale-context";
import { EXECUTE } from "@/lib/i18n/messages/app/execute";
import { memoLine } from "@/lib/plan/destination-kind";

const ACCOUNT = Keypair.random().publicKey();
const DESTINATION = Keypair.random().publicKey();
const MEMO = "18446744073709551615";
const ASK: MergeConfirmation = {
  account: ACCOUNT,
  destination: DESTINATION,
  memo: memoLine({ memo: MEMO, memoType: "id" }),
  action: "sign",
};

afterEach(() => {
  cleanup();
  mock.restore();
});

async function show(locale: Locale = "en", ask: MergeConfirmation = ASK) {
  const onConfirm = mock(() => {});
  const onCancel = mock(() => {});
  await act(async () => {
    render(
      <LocaleProvider locale={locale}>
        <MergeConfirmDialog confirmation={ask} onConfirm={onConfirm} onCancel={onCancel} />
      </LocaleProvider>
    );
  });
  return { onConfirm, onCancel, dialog: screen.getByRole("dialog") };
}

describe("the merge confirmation", () => {
  for (const locale of ["en", "es"] as const) {
    test(`names the account, the destination and the memo in full, and what cannot be undone (${locale})`, async () => {
      const { dialog } = await show(locale);
      const T = EXECUTE[locale].mergeConfirm;
      expect(within(dialog).getByTestId("close-source").textContent).toContain(ACCOUNT);
      expect(within(dialog).getByTestId("close-destination").textContent).toContain(DESTINATION);
      expect(within(dialog).getByTestId("memo-line").textContent).toContain(MEMO);
      expect(dialog.textContent).toContain(T.body);
      expect(within(dialog).getByRole("button", { name: T.confirm })).toBeDefined();
    });
  }

  test("opens with focus on the dialog, not on a button", async () => {
    const { dialog } = await show();
    expect(document.activeElement).toBe(dialog);
  });

  test("Enter or Space alone confirms nothing", async () => {
    const { dialog, onConfirm, onCancel } = await show();
    for (const key of ["Enter", " "]) {
      fireEvent.keyDown(dialog, { key });
      fireEvent.keyUp(dialog, { key });
      fireEvent.keyDown(document.body, { key });
    }
    expect(dialog.querySelector("form")).toBeNull();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
  });

  test("Escape and the scrim cancel", async () => {
    const { dialog, onConfirm, onCancel } = await show();
    fireEvent.keyDown(dialog, { key: "Escape" });
    fireEvent.click(document.querySelector("[data-dialog-scrim]")!);
    expect(onCancel).toHaveBeenCalledTimes(2);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  test("only the close button confirms, and Cancel comes first", async () => {
    const { dialog, onConfirm, onCancel } = await show();
    const T = EXECUTE.en.mergeConfirm;
    const buttons = within(dialog)
      .getAllByRole("button")
      .filter((b) => b.textContent === T.cancel || b.textContent === T.confirm);
    expect(buttons.map((b) => b.textContent)).toEqual([T.cancel, T.confirm]);
    fireEvent.click(buttons[0]);
    expect(onCancel).toHaveBeenCalledTimes(1);
    fireEvent.click(buttons[1]);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  for (const locale of ["en", "es"] as const) {
    test(`what is already signed is closed and sent, not signed (${locale})`, async () => {
      const { dialog } = await show(locale, { ...ASK, action: "send" });
      const T = EXECUTE[locale].mergeConfirm;
      expect(within(dialog).getByRole("button", { name: T.confirmSend })).toBeDefined();
      expect(within(dialog).queryByRole("button", { name: T.confirm })).toBeNull();
    });
  }
});
