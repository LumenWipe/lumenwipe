import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { StrKey } from "@stellar/stellar-sdk";
import request from "supertest";
import type { AccountState } from "@lumenwipe/types";
import { AppModule } from "@/app.module";
import { JsonLogger } from "@/common/json-logger";
import { configureApp } from "@/configure-app";
import { DESTINATION_ACK_CHOICE, destinationDecisionId } from "@/lib/close-api/decisions";
import * as readAccount from "@/lib/close-api/read-account";
import { emptyDefiPositionsResult } from "../unit/fixtures/defi-positions";

const KEY = "e2e_locale_transactions_key";
const auth = { Authorization: `Bearer ${KEY}` };
const SOURCE = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 1));
const DEST = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 2));
const ISSUER = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 3));
const ACK = { id: destinationDecisionId(DEST), choice: DESTINATION_ACK_CHOICE };

let app: INestApplication;

beforeAll(async () => {
  process.env.API_KEYS = `test=${KEY}`;
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication({ bodyParser: false });
  configureApp(app, new JsonLogger(() => undefined));
  await app.init();
});

afterAll(async () => {
  await app.close();
});

function heldUsdc(): AccountState {
  return {
    address: SOURCE,
    network: "testnet",
    sequence: "100",
    nativeBalanceLumens: "50.0000000",
    dataEntries: [],
    signers: [{ key: SOURCE, weight: 1, type: "ed25519_public_key" }],
    thresholds: { low: 0, med: 1, high: 1 },
    numSubEntries: 1,
    numSponsoring: 0,
    sponsoredBy: null,
    authImmutable: false,
    trustlines: [
      {
        asset: `USDC:${ISSUER}`,
        balance: "1.0000000",
        authorized: true,
        authorization: "authorized",
        clawbackEnabled: false,
        issuer: ISSUER,
        code: "USDC",
      },
    ],
    openOffers: [],
    poolShares: [],
    claimableBalances: [],
    subEntryMismatch: false,
    sponsoredEntries: [],
    sponsorshipEnumerationIncomplete: false,
    defiPositions: emptyDefiPositionsResult(SOURCE),
    defiPositionsWarnings: [],
  };
}

const REFUSALS: Record<string, { body: Record<string, unknown>; es: string }> = {
  destinationNotAcknowledged: {
    body: { source: SOURCE, destination: DEST, decisions: [] },
    es:
      "Este destino no es una dirección de depósito de exchange reconocida. Confirma que es una " +
      "cuenta que controlas antes de cerrar hacia ella: un cierre directo a una dirección de un " +
      "exchange o de un custodio no se puede acreditar y los fondos se pierden.",
  },
  textMemoTooLong: {
    body: { source: SOURCE, destination: DEST, decisions: [ACK], memo: "x".repeat(29) },
    es: "Un memo de texto puede tener como máximo 28 bytes.",
  },
  needsDecisions: {
    body: { source: SOURCE, destination: DEST, decisions: [ACK], memo: "a" },
    es: "Resuelve todas las decisiones pendientes antes de pedir las transacciones.",
  },
};

describe("close/transactions refuses in the language the request asked for", () => {
  for (const [name, { body, es }] of Object.entries(REFUSALS)) {
    test(`${name}: Spanish, with the English status, code, request id and Vary`, async () => {
      const read = spyOn(readAccount, "readAccountState").mockResolvedValue(heldUsdc());
      try {
        const send = (language: string) =>
          request(app.getHttpServer())
            .post("/v1/testnet/close/transactions")
            .set(auth)
            .set("Accept-Language", language)
            .send(body);
        const english = await send("en");
        const spanish = await send("es");
        expect(spanish.status).toBe(english.status);
        expect(spanish.body.error.code).toBe(english.body.error.code);
        expect(spanish.body.error.details).toEqual(english.body.error.details);
        expect(spanish.body.error.message).toBe(es);
        expect(english.body.error.message).not.toBe(es);
        expect(spanish.body.error.requestId).toBe(spanish.headers["x-request-id"]);
        expect(spanish.headers["vary"]).toBe("Accept-Language");
      } finally {
        read.mockRestore();
      }
    });
  }
});
