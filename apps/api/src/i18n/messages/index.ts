import { ACCOUNT_MESSAGES } from "./account";
import { BLOCKER_MESSAGES } from "./blockers";
import { CHECK_MESSAGES } from "./checks";
import { ENVELOPE_MESSAGES } from "./envelope";
import { ERROR_MESSAGES } from "./errors";
import { EXIT_MESSAGES } from "./exits";
import { NOTE_MESSAGES } from "./notes";
import { RELAY_MESSAGES } from "./relay";
import { STEP_MESSAGES } from "./steps";
import { SUBMIT_MESSAGES } from "./submit";
import { TRANSACTION_MESSAGES } from "./transactions";

export const MESSAGES = {
  ...STEP_MESSAGES,
  ...BLOCKER_MESSAGES,
  ...NOTE_MESSAGES,
  ...ERROR_MESSAGES,
  ...ENVELOPE_MESSAGES,
  ...EXIT_MESSAGES,
  ...TRANSACTION_MESSAGES,
  ...CHECK_MESSAGES,
  ...SUBMIT_MESSAGES,
  ...RELAY_MESSAGES,
  ...ACCOUNT_MESSAGES,
};
