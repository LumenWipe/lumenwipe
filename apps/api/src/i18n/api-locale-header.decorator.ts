import { ApiHeader } from "@nestjs/swagger";

/** Documents `Accept-Language` on every route: any response's plain-language text follows it. */
export const ApiLocaleHeader = (): MethodDecorator & ClassDecorator =>
  ApiHeader({
    name: "Accept-Language",
    required: false,
    description:
      "The language of the response's plain-language text (messages, step titles and " +
      "descriptions, notes, reasons and warnings): `en` (the default) or `es`. Matched on each " +
      "range's primary subtag and weighted by its quality; anything malformed or unsupported " +
      "reads as `en`. Codes, statuses, amounts, addresses, hashes and transaction XDR never " +
      "change with it, and an integrator or admin message, a message naming a request field and a " +
      "signed challenge stay English.",
  });
