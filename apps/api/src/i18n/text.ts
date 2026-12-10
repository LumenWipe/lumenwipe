import { MESSAGES } from "./messages";
import type { Message } from "./messages/define";
import type { Locale } from "./locale";
import { noteLocalizedText } from "./text-scope";

type Catalog = typeof MESSAGES;

export type MessageKey = keyof Catalog;

type ParamsOf<K extends MessageKey> = Catalog[K] extends Message<infer P> ? P : never;

/** A string parameter may be a whole message of its own, rendered in the same language. */
type Input<P> = { [F in keyof P]: P[F] extends string ? string | Text : P[F] };

/** A message and its parameters, rendered in whichever language the response is written in. */
export class Text {
  constructor(
    readonly key: MessageKey,
    readonly params: Readonly<Record<string, unknown>> | undefined
  ) {}
}

export function text<K extends MessageKey>(
  key: K,
  ...params: ParamsOf<K> extends void ? [] : [Input<ParamsOf<K>>]
): Text {
  return new Text(key, params[0] as Readonly<Record<string, unknown>> | undefined);
}

export function render(t: Text, locale: Locale): string {
  const params =
    t.params &&
    Object.fromEntries(
      Object.entries(t.params).map(([k, v]) => [k, v instanceof Text ? render(v, locale) : v])
    );
  return (MESSAGES[t.key] as Message<unknown>)[locale](params);
}

export function english(t: Text): string {
  return render(t, "en");
}

const TEXTS = Symbol("texts");

type Texts = Readonly<Record<string, Text>>;

/**
 * Keeps beside `value` the message behind each named field, which already holds its English, so
 * the response boundary can write the field in the request's language. Not enumerable: JSON, a
 * spread and a deep equality all see the plain object, and a copy that should keep the messages
 * says so with `carryTexts`.
 */
export function localized<T extends object>(value: T, texts: { [F in keyof T]?: Text }): T {
  noteLocalizedText();
  Object.defineProperty(value, TEXTS, {
    value: { ...textsOf(value), ...texts },
    configurable: true,
  });
  return value;
}

export function textsOf(value: object): Texts | undefined {
  return (value as { [TEXTS]?: Texts })[TEXTS];
}

/** The message `holder` keeps for the response, or its English when it keeps none. */
export function messageOf(holder: { message: string }): string | Text {
  return textsOf(holder)?.message ?? holder.message;
}

/** `to`, with the messages `from` keeps for the fields `to` has. */
export function carryTexts<T extends object>(from: object, to: T): T {
  const texts = textsOf(from);
  if (!texts) return to;
  const kept = Object.fromEntries(Object.entries(texts).filter(([field]) => field in to));
  return localized(to, kept as { [F in keyof T]?: Text });
}

/** `{ code, message }`, the message kept for the response boundary to write in its language. */
export function codedMessage<C extends string>(
  code: C,
  message: Text
): { code: C; message: string } {
  return localized({ code, message: english(message) }, { message });
}

/** A decision option and its note, the note kept for the response boundary like a message. */
export function optionNote<I extends string>(id: I, note: Text): { id: I; note: string } {
  return localized({ id, note: english(note) }, { note });
}
