import { ApiHeader } from "@nestjs/swagger";

/** Documents `Accept-Language` on a route whose text follows the request locale. */
export const ApiLocaleHeader = (): MethodDecorator =>
  ApiHeader({
    name: "Accept-Language",
    required: false,
    description:
      "The language of the step titles and descriptions, the blocker messages, the decision " +
      "option notes and the error messages: `en` (the default) or `es`. Matched on each range's primary subtag and weighted by its quality; " +
      "anything malformed or unsupported reads as `en`. Codes, amounts, addresses and the plan " +
      "hash never change with it.",
  });
