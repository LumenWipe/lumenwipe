import { spyOn } from "bun:test";
import * as mergePreflight from "@/lib/close-api/merge-preflight";

/** Finds nothing against the merge, so a test that is not about it needs neither a ledger nor a
 *  destination. Undone by `mock.restore()`. */
export function stubMergePreflight(): void {
  spyOn(mergePreflight, "startMergePreflight").mockReturnValue(async () => []);
}
