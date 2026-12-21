import { LocalizedError } from "../i18n";

/** Thrown for invalid client input; mapped to HTTP 400 by the app error handler (message rendered in the request locale). */
export class BadInput extends LocalizedError {}
