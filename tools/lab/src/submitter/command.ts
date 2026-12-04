import { closeSync, constants, mkdirSync, openSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import type { SubmitterConfig } from "../config";
import { resolveBalanceCap, toStroops } from "../guards";
import { LabRefusal, assertOutsideCheckout, checkoutRoot } from "../home";
import type { SubmitterOptions } from "./run";

/** The submitter spends on testnet only: there is no default and no other network. */
export function requireTestnet(value: string | undefined): "testnet" {
  if (value === undefined || value === "") {
    throw new LabRefusal("submitter needs --network testnet; there is no default");
  }
  if (value !== "testnet") {
    throw new LabRefusal(`submitter runs on testnet only, not ${JSON.stringify(value)}`);
  }
  return value;
}

const positive = (value: string, field: string): bigint => {
  const stroops = toStroops(value);
  if (stroops <= 0n) throw new LabRefusal(`${field} must be above 0`);
  return stroops;
};

function wholeNumber(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
  flag: string
): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new LabRefusal(`--${flag} must be a whole number from ${min} to ${max}`);
  }
  return n;
}

export const AUTH_WINDOW_LEDGERS = 12;

export function submitterOptions(
  config: SubmitterConfig,
  flags: { destination?: string; samples?: string; channels?: string },
  submitter: string
): SubmitterOptions {
  const destination = flags.destination;
  if (!destination) throw new LabRefusal("submitter needs --destination");
  if (!StrKey.isValidEd25519PublicKey(destination)) {
    throw new LabRefusal("the destination is not a valid account address");
  }
  if (destination === submitter) throw new LabRefusal("the destination is the submitter itself");
  if (!config.destinations.includes(destination)) {
    throw new LabRefusal(
      "the destination is not on the submitter.destinations allowlist in config.json"
    );
  }
  return {
    destination,
    samples: wholeNumber(flags.samples, 3, 1, 10, "samples"),
    channels: wholeNumber(flags.channels, 3, 2, 8, "channels"),
    subjectBalance: toStroops("5"),
    channelBalance: toStroops("3"),
    authWindow: AUTH_WINDOW_LEDGERS,
    feeCaps: {
      plain: positive(config.feeCapsXlm.plain, "submitter.feeCapsXlm.plain"),
      persistent: positive(config.feeCapsXlm.persistent, "submitter.feeCapsXlm.persistent"),
    },
    budgets: {
      perSubjectCalls: config.perSubjectCalls,
      perSubjectFee: positive(config.perSubjectFeeXlm, "submitter.perSubjectFeeXlm"),
      runFee: positive(config.runFeeXlm, "submitter.runFeeXlm"),
      floatCap: toStroops(resolveBalanceCap(config.floatCapXlm)),
    },
  };
}

/** Writes a new disposable key to `path`, readable by its owner only, and never over one that
 *  exists. Returns its public key. */
export function createSubmitterKey(path: string, root = checkoutRoot()): string {
  assertOutsideCheckout(path, "The submitter key file", root);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const keypair = Keypair.random();
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new LabRefusal(`a submitter key already exists at ${path}`);
    }
    throw error;
  }
  try {
    writeFileSync(fd, `${keypair.secret()}\n`);
  } finally {
    closeSync(fd);
  }
  return keypair.publicKey();
}
