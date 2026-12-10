import { expect, test } from "bun:test";
import { noticeText, type Notice } from "@/lib/i18n/notice";

test("a keyed notice is worded in the language it is shown in", () => {
  const notice: Notice = { key: "planChanged" };
  expect(noticeText(notice, "en")).toMatch(/^Your account changed while the close/);
  expect(noticeText(notice, "es")).toMatch(/^Tu cuenta cambió mientras se preparaba el cierre/);
});

test("a keyed notice takes the values its sentence needs", () => {
  const notice: Notice = { key: "weightNeeded", params: { weight: 2 } };
  expect(noticeText(notice, "en")).toBe(
    "This account needs 2 more signing weight. Connect another signer to continue."
  );
  expect(noticeText(notice, "es")).toContain("un peso de firma de 2");
});

test("a notice that arrived worded is shown as it arrived, in any language", () => {
  const notice: Notice = { text: "The API said no." };
  expect(noticeText(notice, "en")).toBe("The API said no.");
  expect(noticeText(notice, "es")).toBe("The API said no.");
});
