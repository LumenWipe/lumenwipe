import { BLOCKER_MESSAGES } from "./blockers";
import { NOTE_MESSAGES } from "./notes";
import { STEP_MESSAGES } from "./steps";

export const MESSAGES = { ...STEP_MESSAGES, ...BLOCKER_MESSAGES, ...NOTE_MESSAGES };
