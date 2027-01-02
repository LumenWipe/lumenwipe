import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { Suspense } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import * as navigation from "next/navigation";
import AllowancesPage from "@/app/(app)/[network]/allowances/page";
import { rateLimitedResponse } from "@/lib/api/proxy-error";
import { LocaleProvider } from "@/lib/i18n/locale-context";
import { ALLOWANCES } from "@/lib/i18n/messages/app/allowances";
import { useDemolishStore } from "@/store/demolish";

const ACCOUNT = "GC74GMMLV3TEZEDPECBJFJHJAZECEK7AYALUO3WNL4ZDJFLMTVJF6LC5";

beforeEach(() => {
  useDemolishStore.getState().reset();
  spyOn(navigation, "useRouter").mockReturnValue({ replace: mock(() => {}) } as never);
  spyOn(navigation, "useSearchParams").mockReturnValue(new URLSearchParams() as never);
});

afterEach(() => mock.restore());

async function inspect(locale: "en" | "es", answer: Response): Promise<void> {
  spyOn(globalThis, "fetch").mockResolvedValue(answer);
  const params = Promise.resolve({ network: "testnet" as const });
  await act(async () => {
    render(
      <LocaleProvider locale={locale}>
        <Suspense fallback={null}>
          <AllowancesPage params={params} />
        </Suspense>
      </LocaleProvider>
    );
  });
  fireEvent.change(screen.getByRole("textbox"), { target: { value: ACCOUNT } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: ALLOWANCES[locale].page.inspect }));
  });
}

test.each([
  [
    "en",
    "The daily limit for these requests has been reached. Try again in about 7 hours.",
  ] as const,
  [
    "es",
    "Se alcanzó el límite diario de estas solicitudes. Vuelve a intentarlo en unas 7 horas.",
  ] as const,
])("over the daily limit, the inspector in %s says when to try again", async (locale, text) => {
  await inspect(locale, rateLimitedResponse(new Date("2027-01-02T17:30:00Z")));
  expect(document.body.textContent).toContain(text);
  expect(document.body.textContent).not.toContain("Please slow down");
});

test("any other refusal still shows the API's own message", async () => {
  await inspect(
    "en",
    Response.json({ error: { code: "not_found", message: "Account not found." } }, { status: 404 })
  );
  expect(document.body.textContent).toContain("Account not found.");
});
