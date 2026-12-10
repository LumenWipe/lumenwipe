import { BLOCKER_MESSAGES } from "./blockers";
import { ERROR_MESSAGES } from "./errors";
import { NOTE_MESSAGES } from "./notes";
import { STEP_MESSAGES } from "./steps";

export const MESSAGES = {
  ...STEP_MESSAGES,
  ...BLOCKER_MESSAGES,
  ...NOTE_MESSAGES,
  ...ERROR_MESSAGES,
};
