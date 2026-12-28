/**
 * A read started before anyone waits for it. Whoever awaits it still gets its failure. One that
 * comes first, or after the request gave up on the read, is no longer an unhandled rejection, which
 * would end the process.
 */
export function ahead<T>(read: Promise<T>): Promise<T> {
  read.catch(() => undefined);
  return read;
}
