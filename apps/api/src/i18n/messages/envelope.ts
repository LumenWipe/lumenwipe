import { message } from "./define";

/** What a status means when the only English for it was written by Nest or a library. */
const STATUS_ES: Record<number, string> = {
  400: "La solicitud no es válida.",
  401: "La solicitud no está autorizada.",
  403: "La solicitud no está permitida.",
  404: "No existe esta ruta.",
  405: "Este método no está permitido en esta ruta.",
  413: "El cuerpo de la solicitud es demasiado grande.",
  415: "El tipo de contenido de la solicitud no es compatible.",
  422: "La solicitud no se puede procesar.",
  429: "Hiciste demasiadas solicitudes. Espera un momento y vuelve a intentarlo.",
  503: "El servicio no está disponible ahora mismo. Vuelve a intentarlo en un momento.",
};

/** The plain-language message of every envelope the API answers with outside a controller. */
export const ENVELOPE_MESSAGES = {
  "envelope.invalidJson": message(
    () => "Request body must be valid JSON.",
    () => "El cuerpo de la solicitud debe ser JSON válido."
  ),
  "envelope.tooLarge": message(
    ({ limit }: { limit: string }) => `Request body must be at most ${limit}.`,
    ({ limit }) => `El cuerpo de la solicitud debe tener como máximo ${limit}.`
  ),
  "envelope.charset": message(
    () => "Request body must be UTF-8 encoded JSON.",
    () => "El cuerpo de la solicitud debe ser JSON codificado en UTF-8."
  ),
  "envelope.encoding": message(
    () => "Request body must not use a content encoding.",
    () => "El cuerpo de la solicitud no debe usar una codificación de contenido."
  ),
  "envelope.notJson": message(
    () => "Request body must be JSON (Content-Type: application/json).",
    () => "El cuerpo de la solicitud debe ser JSON (Content-Type: application/json)."
  ),
  "envelope.notObject": message(
    () => "Request body must be a JSON object.",
    () => "El cuerpo de la solicitud debe ser un objeto JSON."
  ),
  "envelope.invalidNetwork": message(
    () => "Invalid network.",
    () => "La red no es válida."
  ),
  "envelope.invalidNetworkBare": message(
    () => "Invalid network",
    () => "La red no es válida."
  ),
  "envelope.unauthorized": message(
    () => "A valid API key is required.",
    () => "Se necesita una API key válida."
  ),
  "envelope.keyNetwork": message(
    () => "This API key is not allowed on this network.",
    () => "Esta API key no está permitida en esta red."
  ),
  "envelope.rateLimited": message(
    () => "ThrottlerException: Too Many Requests",
    () => "Hiciste demasiadas solicitudes. Espera un momento y vuelve a intentarlo."
  ),
  "envelope.internal": message(
    () => "Something went wrong. Please try again.",
    () => "Algo salió mal. Vuelve a intentarlo."
  ),
  // The English is whatever Nest or a library wrote, which can quote the caller's path; the
  // Spanish is fixed per status and never repeats it.
  "envelope.status": message(
    ({ original }: { original: string; status: number }) => original,
    ({ status }) =>
      STATUS_ES[status] ??
      (status >= 500
        ? "Algo salió mal. Vuelve a intentarlo."
        : "No se pudo completar la solicitud.")
  ),
};
