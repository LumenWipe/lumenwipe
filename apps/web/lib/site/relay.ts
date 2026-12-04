/** How far, in stroops, the relay account's forward may fall under the balance read before
 *  signing, as the terms state it. verify.ts enforces the same bound, and
 *  tests/unit/verify.test.ts fails when the two differ. */
export const RELAY_FORWARD_TOLERANCE_STROOPS = 100_000;
