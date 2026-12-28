import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { copyIn } from "../e2e/helpers/copy";

const E2E = join(import.meta.dir, "..", "e2e");

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "a11y" ? [] : files(path);
    return /\.ts$/.test(entry.name) ? [path] : [];
  });
}

/** Every literal the nightly suite finds the page by, as `copy(...)` or `copyIn(locale, ...)` is
 *  given it. */
const LITERALS = files(E2E).flatMap((file) =>
  [
    ...readFileSync(file, "utf8").matchAll(
      /\bcopy(?:In\(\w+, |\()(\/(?:\\\/|[^/\n])+\/[a-z]*|"(?:\\"|[^"\n])*")\)/g
    ),
  ].map((m) => ({ at: relative(E2E, file), literal: m[1]! }))
);

describe("the nightly suite finds every page by copy it has in Spanish", () => {
  test("it has literals to check", () => {
    expect(LITERALS.length).toBeGreaterThan(100);
  });

  test("each one names a sentence the dictionaries or the API hold in Spanish", () => {
    const missing: string[] = [];
    for (const { at, literal } of LITERALS) {
      const english = new Function(`return ${literal}`)() as string | RegExp;
      try {
        const spanish = copyIn("es", english as string);
        if (String(spanish) === String(english))
          missing.push(`${at}: ${literal} is not translated`);
      } catch (err) {
        missing.push(`${at}: ${(err as Error).message}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
