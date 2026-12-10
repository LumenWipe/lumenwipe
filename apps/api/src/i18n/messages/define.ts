/** One message in every supported language, each rendered from the same parameters. */
export interface Message<P> {
  en: (params: P) => string;
  es: (params: P) => string;
}

export function message(en: () => string, es: () => string): Message<void>;
export function message<P>(en: (params: P) => string, es: (params: P) => string): Message<P>;
export function message<P>(en: (params: P) => string, es: (params: P) => string): Message<P> {
  return { en, es };
}

/** "1 trustline", "2 trustlines": the count, then the form it takes. */
export function count(n: number, one: string, other: string): string {
  return `${n} ${n === 1 ? one : other}`;
}
