import { BLOCKER_MESSAGES } from "./blockers";
import { ENVELOPE_MESSAGES } from "./envelope";
import { ERROR_MESSAGES } from "./errors";
import { EXIT_MESSAGES } from "./exits";
import { NOTE_MESSAGES } from "./notes";
import { STEP_MESSAGES } from "./steps";

export const MESSAGES = {
  ...STEP_MESSAGES,
  ...BLOCKER_MESSAGES,
  ...NOTE_MESSAGES,
  ...ERROR_MESSAGES,
  ...ENVELOPE_MESSAGES,
  ...EXIT_MESSAGES,
};
