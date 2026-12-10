import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Account, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import request from "supertest";
import { AppModule } from "@/app.module";
import { JsonLogger } from "@/common/json-logger";
import { configureApp } from "@/configure-app";
import * as submitModule from "@/lib/stellar/submit";
import { rpcErrorText, TxPendingError, TxSubmitError } from "@/lib/utils/errors";

const KEY = "e2e_locale_submit_key";
const auth = { Authorization: `Bearer ${KEY}` };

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

afterEach(() => {
  spyOn(submitModule, "submitAndWait").mockRestore();
});

const ENVELOPE = new TransactionBuilder(
  new Account(Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1)).publicKey(), "100"),
  { fee: "100", networkPassphrase: Networks.TESTNET }
)
  .addOperation(Operation.bumpSequence({ bumpTo: "101" }))
  .setTimeout(0)
  .build()
  .toXDR();

const submit = (language: string, signedXdr: string) =>
  request(app.getHttpServer())
    .post("/v1/testnet/submit")
    .set(auth)
    .set("Accept-Language", language)
    .send({ signedXdr });

async function bothLanguages(signedXdr: string) {
  const en = await submit("en", signedXdr);
  const es = await submit("es", signedXdr);
  expect(es.status).toBe(en.status);
  expect(es.body.error.code).toBe(en.body.error.code);
  expect(es.body.error.details).toEqual(en.body.error.details);
  expect(es.body.error.requestId).toBe(es.headers["x-request-id"]);
  expect(es.headers["vary"]).toBe("Accept-Language");
  return { en, es };
}

describe("submit refuses in the language the request asked for", () => {
  test("a rejection the network decided", async () => {
    spyOn(submitModule, "submitAndWait").mockRejectedValue(
      new TxSubmitError(rpcErrorText("tx_bad_seq"), "tx_bad_seq")
    );
    const { en, es } = await bothLanguages(ENVELOPE);
    expect(en.status).toBe(422);
    expect(en.body.error.message).toBe(
      "Sequence number mismatch. Please retry - the account state has changed."
    );
    expect(es.body.error).toMatchObject({
      code: "submit_rejected",
      message:
        "El sequence number no coincide. Vuelve a intentarlo: el estado de la cuenta cambió.",
      details: { resultCode: "tx_bad_seq" },
    });
  });

  test("a transaction not confirmed yet", async () => {
    spyOn(submitModule, "submitAndWait").mockRejectedValue(new TxPendingError("a".repeat(64)));
    const { es } = await bothLanguages(ENVELOPE);
    expect(es.status).toBe(504);
    expect(es.body.error.message).toBe(
      "La transacción se envió y todavía no está confirmada. Búscala por su hash antes de hacer cualquier otra cosa."
    );
  });

  test("an envelope that cannot be decoded", async () => {
    const { es } = await bothLanguages("not-an-envelope");
    expect(es.status).toBe(400);
    expect(es.body.error.message).toBe("No se pudo decodificar el envelope de la transacción.");
  });
});
