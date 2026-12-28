import fs from "node:fs";
import path from "node:path";
import { spyOn } from "bun:test";

/**
 * Runs `run` as if the blog also held the post `file`, given relative to `content/blog`. The post
 * is never written: test files run side by side, so any other one reading the blog would see it,
 * and an interrupted run would leave it there.
 */
export function withPost<T>(file: string, text: string, run: () => T): T {
  const target = path.join(process.cwd(), "content/blog", file);
  const readdir = fs.readdirSync.bind(fs) as (...args: unknown[]) => unknown[];
  const readFile = fs.readFileSync.bind(fs) as (...args: unknown[]) => unknown;
  const listing = spyOn(fs, "readdirSync").mockImplementation(((...args: unknown[]) =>
    args[0] === path.dirname(target)
      ? [...readdir(...args), path.basename(target)]
      : readdir(...args)) as typeof fs.readdirSync);
  const reading = spyOn(fs, "readFileSync").mockImplementation(((...args: unknown[]) =>
    args[0] === target ? text : readFile(...args)) as typeof fs.readFileSync);
  try {
    return run();
  } finally {
    listing.mockRestore();
    reading.mockRestore();
  }
}
