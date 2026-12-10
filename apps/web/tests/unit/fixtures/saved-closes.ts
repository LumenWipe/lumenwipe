import { spyOn } from "bun:test";
import * as sessionStore from "@/lib/session/store";
import type { SessionRecord } from "@/types/session";

/** Answers the saved-close lookups the start and analyze pages make (adopting this account's
 *  close, offering another's) from `records`, for a test that installs no IndexedDB. */
export function stubSavedCloses(records: SessionRecord[] = []) {
  return spyOn(sessionStore, "listSessions").mockImplementation(async () =>
    records.map((r) => structuredClone(r))
  );
}
