import { expect, test } from "bun:test";
import { useState, type ReactElement } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { Keypair } from "@stellar/stellar-sdk";
import DestinationInput from "@/components/account-entry/DestinationInput";
import {
  activeRegistry,
  bundledRegistry,
  isCexAddress,
  setRegistry,
} from "@/lib/exchange-registry";
import { confirmedMemo, type ChosenMemoType } from "@/lib/plan/memo-field";
import type { DestinationChoice } from "@/lib/plan/open-items";

const noop = (): void => {};

const choiceFor = (destination: string): DestinationChoice =>
  isCexAddress(destination, "mainnet") ? "exchange" : "wallet";

function renderInput(
  destination: string,
  choice: DestinationChoice | null = "wallet",
  handlers: { onChoiceChange?: (c: DestinationChoice) => void; onSendToWallet?: () => void } = {}
): void {
  render(
    <DestinationInput
      network="mainnet"
      destination={destination}
      onDestinationChange={noop}
      memo=""
      onMemoChange={noop}
      memoType="text"
      onMemoTypeChange={() => {}}
      memoTypeChosen={false}
      source={Keypair.random().publicKey()}
      acknowledged={false}
      onAcknowledgedChange={noop}
      choice={choice}
      onChoiceChange={handlers.onChoiceChange ?? noop}
      onSendToWallet={handlers.onSendToWallet ?? noop}
    />
  );
}

test("before the user says where it goes, no memo and no confirmation are asked", () => {
  renderInput(Keypair.random().publicKey(), null);
  expect(screen.getByRole("group", { name: "Where are you sending it?" })).toBeDefined();
  expect(screen.getByRole("radio", { name: /My wallet/ })).toBeDefined();
  expect(screen.getByRole("radio", { name: /An exchange/ })).toBeDefined();
  expect(screen.getByRole("textbox", { name: /Destination address/ })).toBeDefined();
  expect(screen.queryByRole("textbox", { name: /Payment memo/ })).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
});

test("a wallet asks for its address and a confirmation, never a memo", () => {
  renderInput(Keypair.random().publicKey(), "wallet");
  expect(screen.getByRole("textbox", { name: /Your wallet address/ })).toBeDefined();
  expect(screen.queryByRole("textbox", { name: /Payment memo/ })).toBeNull();
  const box = screen.getByRole("checkbox", {
    name: "I confirm this address is mine and not an exchange's.",
  });
  const hint = document.getElementById(box.getAttribute("aria-describedby") ?? "");
  expect(hint?.textContent).toContain('choose "An exchange" above');
});

test("no confirmation is asked before the wallet address is a valid address", () => {
  renderInput("GABC", "wallet");
  expect(screen.queryByRole("checkbox")).toBeNull();
});

test("an exchange we recognize is named, and its memo is asked for", () => {
  const listed = activeRegistry().entries.find(
    (e) => e.requiresMemo && e.memoType === "id" && e.network !== "testnet"
  );
  if (!listed) throw new Error("no id exchange");
  renderInput(listed.address, "exchange");
  expect(screen.getByTestId("destination-recognized").textContent).toBe(
    `We recognize this address: ${listed.name}.`
  );
  expect(screen.getByRole("textbox", { name: /Payment memo/ })).toBeDefined();
  expect(screen.queryByRole("checkbox")).toBeNull();
});

test("an exchange we do not know gets no checkbox and no memo, only the way that works", () => {
  const sent: string[] = [];
  renderInput(Keypair.random().publicKey(), "exchange", {
    onSendToWallet: () => sent.push("wallet"),
  });
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.queryByRole("textbox", { name: /Payment memo/ })).toBeNull();
  expect(
    screen.getByText("We don't know this exchange, so we can't send to it directly.")
  ).toBeDefined();
  const ask = screen.getByRole("link", { name: "Ask us to add this exchange" });
  expect(ask.getAttribute("href")).toBe(
    "https://github.com/LumenWipe/lumenwipe/issues/new?template=exchange_request.md"
  );

  fireEvent.click(screen.getByRole("button", { name: "Send to my wallet" }));
  expect(sent).toEqual(["wallet"]);
});

test("an exchange address entered as a wallet is named, and one press asks for its memo", () => {
  const listed = activeRegistry().entries.find((e) => e.requiresMemo && e.network !== "testnet");
  if (!listed) throw new Error("no exchange");
  const chosen: DestinationChoice[] = [];
  renderInput(listed.address, "wallet", { onChoiceChange: (c) => chosen.push(c) });
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.queryByRole("textbox", { name: /Payment memo/ })).toBeNull();
  expect(screen.getByText(`This is a ${listed.name} deposit address, not a wallet.`)).toBeDefined();

  fireEvent.click(screen.getByRole("button", { name: `It's ${listed.name}: ask for the memo` }));
  expect(chosen).toEqual(["exchange"]);
});

const exchange = (type: "text" | "id") => {
  const entry = activeRegistry().entries.find((e) => e.requiresMemo && e.memoType === type);
  if (!entry) throw new Error(`no ${type} exchange`);
  return entry;
};

function Controlled({
  destination,
  initialMemo = "",
  types = [],
}: {
  destination: string;
  initialMemo?: string;
  types?: ChosenMemoType[];
}): ReactElement {
  const [memo, setMemo] = useState(initialMemo);
  const [memoType, setMemoType] = useState<ChosenMemoType>("text");
  const [chosenFor, setChosenFor] = useState<string | null>(null);
  return (
    <DestinationInput
      network="mainnet"
      destination={destination}
      onDestinationChange={noop}
      memo={memo}
      onMemoChange={setMemo}
      memoType={memoType}
      onMemoTypeChange={(type) => {
        types.push(type);
        setMemoType(type);
        setChosenFor(destination);
      }}
      memoTypeChosen={chosenFor === destination}
      source={Keypair.random().publicKey()}
      acknowledged
      onAcknowledgedChange={noop}
      choice={choiceFor(destination)}
      onChoiceChange={noop}
      onSendToWallet={noop}
    />
  );
}

const memoInput = () => screen.getByRole("textbox", { name: /Payment memo/ }) as HTMLInputElement;

test("the memo counts bytes live and limits nothing as it is typed", () => {
  render(<Controlled destination={exchange("text").address} />);
  const input = memoInput();
  expect(input.getAttribute("maxlength")).toBeNull();
  expect(input.getAttribute("type")).toBe("text");

  fireEvent.change(input, { target: { value: "€".repeat(10) } });

  expect(input.value).toBe("€".repeat(10));
  expect(screen.getByText("30 / 28 bytes")).toBeDefined();
});

test("a memo over the limit shows its error once the field is left", () => {
  render(<Controlled destination={exchange("text").address} />);
  const input = memoInput();
  fireEvent.change(input, { target: { value: "€".repeat(10) } });
  expect(screen.queryByText(/A text memo holds at most 28/)).toBeNull();

  fireEvent.blur(input);

  expect(screen.getByText("This memo is 30 bytes. A text memo holds at most 28.")).toBeDefined();
  expect(input.getAttribute("aria-invalid")).toBe("true");
});

/** Serves the bundled registry plus one exchange it does not list, then restores what was there,
 *  so no test depends on what another left in module state. */
function withSnapshotOnly(memoType: "text" | "id", run: (address: string) => void): void {
  const address = Keypair.random().publicKey();
  const before = activeRegistry();
  const bundled = bundledRegistry();
  setRegistry({
    ...bundled,
    served: true,
    entries: [
      ...bundled.entries,
      {
        address,
        name: "Newly Listed",
        domain: "example.com",
        requiresMediator: false,
        requiresMemo: true,
        memoType,
      },
    ],
  });
  try {
    run(address);
  } finally {
    setRegistry(before);
  }
}

const radio = (name: string) => screen.getByRole("radio", { name }) as HTMLInputElement;

test("an exchange only the served registry lists asks for its memo type, with none picked", () => {
  withSnapshotOnly("id", (address) => {
    render(<Controlled destination={address} />);

    expect(radio("Text").checked).toBe(false);
    expect(radio("ID (numbers only)").checked).toBe(false);
    expect(
      screen.getByText(/Check the memo type on Newly Listed's deposit page and choose it here/)
    ).toBeDefined();
    expect(screen.getByText("Newly Listed requires a memo for all deposits.")).toBeDefined();
    expect(screen.queryByText(/numeric memo/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

test("the type picked for an exchange only the served registry lists is the one confirmed", () => {
  withSnapshotOnly("id", (address) => {
    const types: ChosenMemoType[] = [];
    render(<Controlled destination={address} initialMemo="4411" types={types} />);

    fireEvent.click(radio("Text"));

    expect(types).toEqual(["text"]);
    expect(radio("Text").checked).toBe(true);
    expect(confirmedMemo(address, "mainnet", "4411", types[0])).toEqual({
      memo: "4411",
      memoType: "text",
    });
    const alert = screen.getByRole("alert").textContent ?? "";
    expect(alert).toContain(
      "Newly Listed's deposit rules list a numeric memo, not the text memo you chose."
    );
    expect(alert).toContain("If you are sure of your choice, choose another destination.");

    fireEvent.click(radio("ID (numbers only)"));

    expect(types).toEqual(["text", "id"]);
    expect(confirmedMemo(address, "mainnet", "4411", types[1])).toEqual({
      memo: "4411",
      memoType: "id",
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

test("a bundled exchange keeps its own memo type with no choice offered", () => {
  const before = activeRegistry();
  setRegistry(bundledRegistry());
  try {
    const listed = exchange("id");
    render(<Controlled destination={listed.address} initialMemo="4411" />);
    expect(screen.queryByRole("group", { name: "Memo type" })).toBeNull();
    expect(
      screen.getByText(`${listed.name} requires a numeric memo for all deposits.`)
    ).toBeDefined();
    expect(confirmedMemo(listed.address, "mainnet", "4411", "text")?.memoType).toBe("id");
  } finally {
    setRegistry(before);
  }
});

test("a listed exchange takes its own memo type, with no choice offered", () => {
  render(<Controlled destination={exchange("id").address} />);
  expect(screen.queryByRole("group", { name: "Memo type" })).toBeNull();
  expect(memoInput().getAttribute("inputmode")).toBe("numeric");
});

test("an id memo refuses a non-digit edit whole instead of stripping it", () => {
  render(<Controlled destination={exchange("id").address} initialMemo="12" />);
  const input = memoInput();

  fireEvent.change(input, { target: { value: "12a" } });

  expect(input.value).toBe("12");
  expect(screen.getByRole("alert").textContent).toContain("An id memo is digits only.");

  fireEvent.change(input, { target: { value: "123" } });
  expect(input.value).toBe("123");
  expect(screen.queryByText("An id memo is digits only.")).toBeNull();
});

test("an id memo with a leading zero is refused, not rewritten", () => {
  render(<Controlled destination={exchange("id").address} />);
  const input = memoInput();
  fireEvent.change(input, { target: { value: "007" } });
  fireEvent.blur(input);
  expect(input.value).toBe("007");
  expect(screen.getByText("An id memo cannot start with 0.")).toBeDefined();
});

test("a required memo left empty says the exchange needs one", () => {
  render(<Controlled destination={exchange("text").address} />);
  fireEvent.blur(memoInput());
  expect(screen.getByText("This exchange needs a memo.")).toBeDefined();
});

// Synthetic: the shape of a secret seed with a checksum that does not match, never a real key.
const SECRET_SHAPED = "S" + "A".repeat(55);

test.each([
  ["pasted", true],
  ["typed or dropped", false],
])("a secret key %s into the memo is refused and never kept", (_, viaPaste) => {
  const seen: string[] = [];
  function Recording(): ReactElement {
    const [memo, setMemo] = useState("deposit");
    return (
      <DestinationInput
        network="mainnet"
        destination={exchange("text").address}
        onDestinationChange={noop}
        memo={memo}
        onMemoChange={(value) => {
          seen.push(value);
          setMemo(value);
        }}
        memoType="text"
        onMemoTypeChange={noop}
        memoTypeChosen={false}
        source={Keypair.random().publicKey()}
        acknowledged
        onAcknowledgedChange={noop}
        choice="exchange"
        onChoiceChange={noop}
        onSendToWallet={noop}
      />
    );
  }
  render(<Recording />);
  const input = memoInput();

  if (viaPaste) fireEvent.paste(input, { clipboardData: { getData: () => ` ${SECRET_SHAPED}` } });
  fireEvent.change(input, { target: { value: `ref ${SECRET_SHAPED}` } });

  expect(input.value).toBe("");
  expect(seen.some((value) => value.includes(SECRET_SHAPED))).toBe(false);
  expect(document.body.innerHTML).not.toContain(SECRET_SHAPED);
  expect(
    screen
      .getAllByRole("alert")
      .some((a) => a.textContent?.includes("That looks like a secret key."))
  ).toBe(true);

  fireEvent.change(input, { target: { value: "SALARY 2026" } });
  expect(input.value).toBe("SALARY 2026");
  expect(screen.queryByText(/That looks like a secret key/)).toBeNull();
});

test("a listed exchange whose memo type is in dispute is blocked with a way forward", () => {
  const before = activeRegistry();
  const disputed = exchange("text");
  setRegistry({ ...before, memoTypeDisputes: [disputed.address] });
  try {
    render(<Controlled destination={disputed.address} />);
    expect(screen.getByRole("alert").textContent).toContain(
      "Try again later, or choose another destination."
    );
  } finally {
    setRegistry(before);
  }
});
