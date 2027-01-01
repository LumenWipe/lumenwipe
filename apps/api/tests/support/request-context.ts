import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import type { Request, Response } from "express";
import { requestContextMiddleware, runBuildingNothing } from "@/common/request-context";

/** A real, unconnected Node request and response for driving the request-context middleware. */
export function requestPair(): { req: Request; res: Response } {
  const incoming = new IncomingMessage(new Socket());
  incoming.url = "/x";
  // Express adds its helpers to these Node objects at runtime; the middleware reads none before finish.
  const req = incoming as Request;
  const res = new ServerResponse(incoming) as Response;
  res.json = () => res;
  return { req, res };
}

/** Runs `run` inside a fresh request context, as a request handler would. */
export function inRequestContext<T>(
  run: () => Promise<T>,
  deadlineMs?: number,
  headers: Record<string, string> = {}
): Promise<T> {
  const { req, res } = requestPair();
  Object.assign(req.headers, headers);
  return new Promise<T>((resolve, reject) =>
    requestContextMiddleware(deadlineMs)(req, res, () => {
      run().then(resolve, reject);
    })
  );
}

/** Runs `run` in a request of its own that only shows what it reads, as an analysis or a plan. */
export function showing<T>(run: () => Promise<T>, deadlineMs?: number): Promise<T> {
  return inRequestContext(() => runBuildingNothing(run), deadlineMs);
}

/** Runs `run` inside a request that asked for `language`. */
export function inLanguage<T>(language: string, run: () => Promise<T>): Promise<T> {
  return inRequestContext(run, undefined, { "accept-language": language });
}

/**
 * What the response boundary writes for the body `run` answers with, inside a request that asked
 * for `language`, at `status`: the exact value handed to Express's own `res.json`.
 */
export async function respondIn(
  language: string,
  run: () => unknown,
  status = 200
): Promise<unknown> {
  const { req, res } = requestPair();
  req.headers["accept-language"] = language;
  let written: unknown;
  res.json = ((value: unknown) => {
    written = value;
    return res;
  }) as Response["json"];
  await new Promise<void>((resolve, reject) =>
    requestContextMiddleware()(req, res, () => {
      Promise.resolve()
        .then(run)
        .then((body) => {
          res.statusCode = status;
          res.json(body);
          resolve();
        }, reject);
    })
  );
  return written;
}
