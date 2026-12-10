import { english, type Text } from "./text";

/** A failed integrity check: its English is the error's message, its text kept for the response. */
export class CheckFailed extends Error {
  constructor(readonly text: Text) {
    super(english(text));
    this.name = "CheckFailed";
  }
}

/** What a caught check said: its text, or anything else's own English message. */
export function checkReason(err: unknown): string | Text {
  if (err instanceof CheckFailed) return err.text;
  return err instanceof Error ? err.message : String(err);
}
