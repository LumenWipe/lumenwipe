import { expect, test } from "bun:test";
import { ReadMemo } from "@/common/read-memo";

test("a read is shared until it expires, including while in flight", async () => {
  let now = 0;
  let loads = 0;
  const memo = new ReadMemo(1_000, () => now);
  const load = async (): Promise<number> => ++loads;

  expect(await Promise.all([memo.read("k", load), memo.read("k", load)])).toEqual([1, 1]);
  now = 999;
  expect(await memo.read("k", load)).toBe(1);
  expect(await memo.read("other", load)).toBe(2);
  now = 1_000;
  expect(await memo.read("k", load)).toBe(3);
});

test("a rejected read is not kept", async () => {
  const memo = new ReadMemo(1_000, () => 0);
  await expect(memo.read("k", () => Promise.reject(new Error("down")))).rejects.toThrow("down");
  expect(await memo.read("k", () => Promise.resolve("up"))).toBe("up");
});
