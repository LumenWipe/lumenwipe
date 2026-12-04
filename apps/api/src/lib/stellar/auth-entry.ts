import { randomBytes } from "node:crypto";
import { Address, xdr } from "@stellar/stellar-sdk";

/*
 * Soroban authorization entries, as a pure module: it imports the Stellar SDK and `node:crypto`
 * only, so code outside the API (the latency lab) shares this template and this credential-kind
 * table instead of keeping a second copy of either.
 */

const randomInt64 = (): bigint => randomBytes(8).readBigInt64BE();

export function unsignedEntry(
  address: string,
  invocation: xdr.SorobanAuthorizedInvocation
): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(address).toScAddress(),
        nonce: randomInt64(),
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      })
    ),
    rootInvocation: invocation,
  });
}

export type CredentialKind = xdr.SorobanCredentials["type"];

/**
 * The credential kinds a challenge entry may carry, one row per kind the SDK knows. A reader gives
 * the entry's address credentials; null refuses the kind. The type is total over the SDK's union,
 * so a new kind (Protocol 31 proposes two, CAP-90, Draft) does not compile until someone writes its
 * row: supporting it is a deliberate change, never a default.
 *
 * Delegated signers (CAP-71, `sorobanCredentialsAddressWithDelegates`) are refused. The account's
 * own `__check_auth` decides who must have signed, through delegates the entry names and the
 * account must police itself, and each delegate runs its own code on every provider. That rests on
 * CAP-71's text and the SDK's structure, not on host behavior observed here. To accept it later:
 * a real testnet end to end with a deployed delegating account, a cap on the count and depth of
 * delegates, and a reviewed model of the host in `FakeWebAuthRpc`.
 */
export const CREDENTIAL_READERS: {
  readonly [K in CredentialKind]:
    | ((credentials: Extract<xdr.SorobanCredentials, { type: K }>) => xdr.SorobanAddressCredentials)
    | null;
} = {
  sorobanCredentialsSourceAccount: null,
  sorobanCredentialsAddress: (credentials) => credentials.address,
  sorobanCredentialsAddressV2: (credentials) => credentials.addressV2,
  sorobanCredentialsAddressWithDelegates: null,
};

/** The address credentials of an entry when its kind is in the table and readable; null otherwise. */
export function addressCredentialsOf(
  entry: xdr.SorobanAuthorizationEntry
): xdr.SorobanAddressCredentials | null {
  const credentials = entry.credentials;
  // TypeScript cannot correlate `credentials.type` with the reader its row holds, so the lookup is
  // widened to a reader of any kind; each row above is still checked against its own kind.
  const read = CREDENTIAL_READERS[credentials.type] as
    ((credentials: xdr.SorobanCredentials) => xdr.SorobanAddressCredentials) | null;
  return read ? read(credentials) : null;
}

/** An entry and the address credentials it carries. */
export interface AddressEntry {
  entry: xdr.SorobanAuthorizationEntry;
  credentials: xdr.SorobanAddressCredentials;
}

/**
 * The one entry `account` authorized with address credentials, when every entry's credentials are of
 * a kind in `CREDENTIAL_READERS` and every other entry belongs to an address in `others`; null when
 * a kind is refused, an entry belongs to anyone else, or `account` has no entry or more than one.
 */
export function soleAccountEntry(
  entries: readonly xdr.SorobanAuthorizationEntry[],
  account: string,
  others: readonly string[]
): AddressEntry | null {
  const mine: AddressEntry[] = [];
  for (const entry of entries) {
    const credentials = addressCredentialsOf(entry);
    if (!credentials) return null;
    const address = Address.fromScAddress(credentials.address).toString();
    if (address === account) mine.push({ entry, credentials });
    else if (!others.includes(address)) return null;
  }
  return mine.length === 1 ? mine[0]! : null;
}
