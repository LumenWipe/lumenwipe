import { expect, test } from "bun:test";
import { TESTNET_HORIZONS, firstThatReadsAccounts } from "../integration/fixtures/testnet-horizon";
import { fakeFetch } from "../support/fetch";

const [first, second] = TESTNET_HORIZONS;

/** Each server answers an account read with its status, or refuses the connection when null. */
function servers(statuses: Record<string, number | null>): { ask: typeof fetch; asked: string[] } {
  const asked: string[] = [];
  const ask = fakeFetch(async (input: string | URL | Request) => {
    const server = String(input).replace(/\/accounts\/G[A-Z2-7]{55}$/, "");
    asked.push(server);
    const status = statuses[server];
    if (status == null) throw new TypeError("connection refused");
    return new Response("{}", { status });
  });
  return { ask, asked };
}

test("a first server that reads accounts is used, and the second is not asked", async () => {
  const { ask, asked } = servers({ [first]: 404, [second]: 404 });
  expect(await firstThatReadsAccounts(ask)).toBe(first);
  expect(asked).toEqual([first]);
});

test.each([500, 429, null])("a first server that answers %p gives way to the second", async (s) => {
  const { ask, asked } = servers({ [first]: s, [second]: 404 });
  expect(await firstThatReadsAccounts(ask)).toBe(second);
  expect(asked).toEqual([first, second]);
});

test("with neither able to read accounts the first is used, so its own error is what fails", async () => {
  const { ask } = servers({ [first]: 500, [second]: null });
  expect(await firstThatReadsAccounts(ask)).toBe(first);
});
