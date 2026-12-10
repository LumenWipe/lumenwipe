import { ACCOUNT_TEXT_SCENARIOS } from "./response-text/account";
import { EXITS_TEXT_SCENARIOS } from "./response-text/exits";
import { RELAY_TEXT_SCENARIOS } from "./response-text/relay";
import { SUBMIT_TEXT_SCENARIOS } from "./response-text/submit";
import { TRANSACTIONS_TEXT_SCENARIOS } from "./response-text/transactions";

/**
 * Every response text the API writes outside the plan, each under a stable name: DeFi exits,
 * close transactions and their refusals, submission and lookup, the relay and the fee sponsor,
 * and the account reads. `i18n-response-golden.test.ts` holds the English to what was recorded
 * before the text moved into the message catalog; the Spanish tests run the same scenarios.
 */
export const RESPONSE_TEXT_SCENARIOS: Record<string, () => unknown> = {
  ...EXITS_TEXT_SCENARIOS,
  ...TRANSACTIONS_TEXT_SCENARIOS,
  ...SUBMIT_TEXT_SCENARIOS,
  ...RELAY_TEXT_SCENARIOS,
  ...ACCOUNT_TEXT_SCENARIOS,
};
