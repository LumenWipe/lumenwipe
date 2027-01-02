import { AsyncLocalStorage } from "async_hooks";
import { randomUUID } from "crypto";
import { Logger } from "@nestjs/common";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { xdr } from "@stellar/stellar-sdk";
import type { AuthedRequest } from "@/auth/api-key.guard";
import { REQUEST_DEADLINE_MS } from "@/config/constants";
import { negotiateLocale } from "@/i18n/locale";
import { localize } from "@/i18n/localize";
import { TextScope } from "@/i18n/text-scope";
import { createDeadline, type Deadline } from "./deadline";
import type { ReadMemo } from "./read-memo";

export const REQUEST_ID_HEADER = "x-request-id";

/** Two years, covering subdomains, the web's value. Not preloaded: preload is slow to undo. */
export const STRICT_TRANSPORT_SECURITY = "max-age=63072000; includeSubDomains";

interface RequestContext {
  requestId: string;
  sensitive: Set<string>;
  deadline: Deadline;
  providerPins: Map<string, unknown>;
  upstreamCalls: Map<string, number>;
  upstreamMs: Map<string, number>;
  isAnswered?: () => boolean;
  reads?: ReadMemo;
  buildsNothing?: boolean;
}

const storage = new AsyncLocalStorage<RequestContext>();

export function currentRequestId(): string | undefined {
  return storage.getStore()?.requestId;
}

export function currentSensitiveLiterals(): Iterable<string> {
  return storage.getStore()?.sensitive ?? [];
}

/** Aborts once the request has used its whole upstream budget; absent outside a request. */
export function currentDeadline(): Deadline | undefined {
  return storage.getStore()?.deadline;
}

const wasAnswered = (store: RequestContext | undefined): boolean => store?.isAnswered?.() === true;

/** Whether the current request has been answered, or its client has left. One that has only used its
 *  whole upstream budget still waits for what it asked. */
export function isRequestAnswered(): boolean {
  return wasAnswered(storage.getStore());
}

/** Whether nothing more is asked for the current request: it has been answered, its client has left, or
 *  it has used its whole upstream budget. What it left running waits for the next request: the
 *  process gets no processor time without one. */
export function isRequestOver(): boolean {
  const store = storage.getStore();
  return wasAnswered(store) || store?.deadline.remainingMs() === 0;
}

/** What each read settled on, so one request stays on one provider; absent outside a request. */
export function currentProviderPins(): Map<string, unknown> | undefined {
  return storage.getStore()?.providerPins;
}

/** Upstream attempts this request has made, by upstream; absent outside a request. */
export function currentUpstreamCalls(): Map<string, number> | undefined {
  return storage.getStore()?.upstreamCalls;
}

/** Wall-clock time this request spent waiting on each upstream key; absent outside a request. */
export function currentUpstreamMs(): Map<string, number> | undefined {
  return storage.getStore()?.upstreamMs;
}

/** Reads this context may reuse from earlier runs; absent for every request a caller sends. */
export function currentReadMemo(): ReadMemo | undefined {
  return storage.getStore()?.reads;
}

/** Runs a part of the request that only shows what it reads, so no transaction rests on it. */
export function runBuildingNothing<T>(fn: () => T): T {
  const store = storage.getStore();
  return store ? storage.run({ ...store, buildsNothing: true }, fn) : fn();
}

/** Whether this runs inside `runBuildingNothing`. */
export function isBuildingNothing(): boolean {
  return storage.getStore()?.buildsNothing === true;
}

/** Work that several requests may wait for. */
export interface SharedWork<T> {
  /** Gives the current request the result, and keeps the work going for as long as it waits. */
  join(): Promise<T>;
}

/**
 * Starts work that other requests may join. It is over, as `isRequestOver` tells, once all of them
 * have been answered, once the request that started it has used its whole upstream budget, or once it
 * has ended.
 * What this returns can be kept for later requests: it holds on to none of those that waited.
 */
export function shareWork<T>(work: () => Promise<T>): SharedWork<T> {
  const starter = storage.getStore();
  let waiting: Array<RequestContext | undefined> | null = [starter];
  const isAnswered = (): boolean => waiting?.every(wasAnswered) ?? true;
  const result = starter ? storage.run({ ...starter, isAnswered }, work) : work();
  const letGo = (): void => {
    waiting = null;
  };
  result.then(letGo, letGo);
  return {
    join() {
      waiting?.push(storage.getStore());
      return result;
    },
  };
}

/** Marks a value the current request carried (a deposit memo) as never to be logged. */
export function markSensitive(value: unknown): void {
  if (typeof value === "string" && value.length > 0) storage.getStore()?.sensitive.add(value);
}

/**
 * Runs `fn` the way a request of its own would run: a fresh deadline, provider pins and upstream
 * counters, sharing none with the request that happens to be executing. It is over, as
 * `isRequestOver` tells, once what `fn` returns has settled.
 */
export function runInOwnContext<T>(
  deadlineMs: number,
  fn: () => Promise<T>,
  reads?: ReadMemo
): Promise<T> {
  let hasSettled = false;
  const run = storage.run(
    {
      requestId: randomUUID(),
      sensitive: new Set(),
      deadline: createDeadline(deadlineMs),
      providerPins: new Map(),
      upstreamCalls: new Map(),
      upstreamMs: new Map(),
      isAnswered: () => hasSettled,
      ...(reads && { reads }),
    },
    fn
  );
  return run.finally(() => {
    hasSettled = true;
  });
}

function withRequestId(body: unknown, requestId: string): unknown {
  if (typeof body !== "object" || body === null || !("error" in body)) return body;
  const { error } = body as { error: unknown };
  if (typeof error !== "object" || error === null || Array.isArray(error)) return body;
  return { ...body, error: { ...error, requestId } };
}

function severityMethod(status: number): "log" | "warn" | "error" {
  if (status >= 500) return "error";
  if (status >= 400) return "warn";
  return "log";
}

/**
 * Gives every request an id and its locale before anything that can answer it, sets the headers
 * every response carries (`x-request-id`, `Cache-Control: no-store`, `Strict-Transport-Security`,
 * `X-Content-Type-Options: nosniff`, `Vary: Accept-Language`), writes every JSON body's localized
 * text in the negotiated language, copies the id into any error envelope, and writes one access
 * line when the response finishes. The locale is read here and nowhere else: a builder, a hash or
 * a cache never sees it. The access line never carries the `Accept-Language` value: it is
 * caller-controlled text.
 *
 * The id is always generated here: a caller-supplied one would let a client forge or inject
 * into the log line it is meant to be matched against. The access line carries the matched route
 * pattern, never the raw path, because paths hold account addresses.
 */
export function requestContextMiddleware(deadlineMs: number = REQUEST_DEADLINE_MS): RequestHandler {
  const logger = new Logger("http");
  return (req: Request, res: Response, next: NextFunction): void => {
    const requestId = randomUUID();
    const startedAt = process.hrtime.bigint();
    res.setHeader(REQUEST_ID_HEADER, requestId);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Strict-Transport-Security", STRICT_TRANSPORT_SECURITY);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Vary", "Accept-Language");
    const upstreamCalls = new Map<string, number>();
    const upstreamMs = new Map<string, number>();

    const locale = negotiateLocale(req.headers["accept-language"]);
    const texts = new TextScope();
    const json = res.json.bind(res);
    // Localized first: the request id's copy of an error envelope drops the messages kept beside it.
    res.json = ((body?: unknown) => {
      const written = texts.carriesText ? localize(body, locale) : body;
      return json(res.statusCode >= 400 ? withRequestId(written, requestId) : written);
    }) as Response["json"];

    res.on("finish", () => {
      if (req.path === "/health") return;
      const params = req.params as Record<string, string | undefined> | undefined;
      logger[severityMethod(res.statusCode)]({
        message: "request",
        route: req.route ? `${req.baseUrl}${String(req.route.path)}` : "unrouted",
        status: res.statusCode,
        latencyMs: Math.round(Number(process.hrtime.bigint() - startedAt) / 1e6),
        keyLabel: (req as AuthedRequest).apiKeyLabel,
        network: params?.network,
        ...(res.locals?.deprecatedAlias === true && { deprecatedAlias: true }),
        ...(upstreamCalls.size > 0 && { upstreamCalls: Object.fromEntries(upstreamCalls) }),
        ...(upstreamMs.size > 0 && {
          upstreamMs: Object.fromEntries([...upstreamMs].map(([k, ms]) => [k, Math.round(ms)])),
        }),
      });
    });

    texts.run(() =>
      storage.run(
        {
          requestId,
          sensitive: new Set(),
          deadline: createDeadline(deadlineMs),
          providerPins: new Map(),
          upstreamCalls,
          upstreamMs,
          isAnswered: () => res.writableEnded || res.destroyed,
        },
        next
      )
    );
  };
}

function memoOfEnvelope(signedXdr: string): string | undefined {
  try {
    const envelope = xdr.TransactionEnvelope.fromXdr(signedXdr, "base64");
    let tx: xdr.Transaction;
    if (envelope.type === "envelopeTypeTxFeeBump") tx = envelope.feeBump.tx.innerTx.v1.tx;
    else if (envelope.type === "envelopeTypeTx") tx = envelope.v1.tx;
    else return undefined;
    const memo = tx.memo;
    if (memo.type === "memoText") return memo.text.toString();
    if (memo.type === "memoId") return memo.id.toString();
  } catch {
    return undefined;
  }
  return undefined;
}

/** After body parsing: the memo is the one body value that identifies a deposit, so it is
 *  registered for removal from every line the rest of the request writes, whether it arrived as a
 *  field or inside a signed envelope. */
export const registerRequestSecrets: RequestHandler = (req, _res, next) => {
  const body: unknown = req.body;
  if (typeof body === "object" && body !== null) {
    const { memo, signedXdr } = body as { memo?: unknown; signedXdr?: unknown };
    markSensitive(memo);
    if (typeof signedXdr === "string") markSensitive(memoOfEnvelope(signedXdr));
  }
  next();
};
