import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { Keypair } from "@stellar/stellar-sdk";
import * as navigation from "next/navigation";
import ReviewView from "@/components/review/ReviewView";
import { useDemolishStore } from "@/store/demolish";
import { useNetworkStore } from "@/store/network";
import type { PlannedStep } from "@/types/plan";

const STEP: PlannedStep = {
  index: 0,
  type: "MERGE",
  title: "MERGE",
  description: "",
  operationCount: 1,
  estimatedFeeLumens: "0.0000100",
  txXdr: null,
  status: "pending",
  txHash: null,
  error: null,
};

beforeEach(() => {
  useNetworkStore.setState({ network: "mainnet" });
  useDemolishStore.getState().reset();
  useDemolishStore
    .getState()
    .setAddresses(Keypair.random().publicKey(), Keypair.random().publicKey());
  useDemolishStore.getState().setPlan([STEP]);
  useDemolishStore.getState().setPhase("PREFLIGHT_COMPLETE");
  spyOn(navigation, "useRouter").mockImplementation(
    () => ({ push: () => {}, replace: () => {} }) as never
  );
});

afterEach(() => mock.restore());

async function show() {
  await act(async () => {
    render(<ReviewView network="mainnet" />);
  });
}

test("the review links the terms and the privacy policy in a new tab", async () => {
  await show();
  const row = screen.getByTestId("review-legal-links");
  expect(row.textContent).toContain("Terms and privacy apply");
  for (const [name, href] of [
    [/Terms of Use/, "/terms"],
    [/Privacy Policy/, "/privacy"],
  ] as const) {
    const link = screen.getByRole("link", { name });
    expect(link.getAttribute("href")).toBe(href);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link.textContent).toContain("(opens in a new tab)");
  }
});

test("the links add no checkbox, and the consent alone still gates the confirm", async () => {
  await show();
  expect(screen.getAllByRole("checkbox")).toHaveLength(1);
  const confirm = screen.getByRole("button", { name: /Continue to signing/ });
  expect(confirm.hasAttribute("disabled")).toBe(true);
  fireEvent.click(screen.getByRole("checkbox"));
  expect(confirm.hasAttribute("disabled")).toBe(false);
});
