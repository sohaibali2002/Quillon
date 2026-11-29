// Errors that cross the server boundary.
//
// A provider or upstream SDK error message is not ours to publish: it can carry
// the upstream URL, the org and model ids, request fragments and the provider's
// own wording. Routes log the real error with a correlation id and answer with
// a fixed sentence plus that id, so an operator can find the cause in the log
// while the caller learns nothing about the internals.

import { randomUUID } from "node:crypto";

export type PublicFailure = { message: string; ref: string };

/** Logs `error` in full and returns a message safe to send to the caller. */
export function publicFailure(error: unknown, fallback: string): PublicFailure {
  const ref = randomUUID().slice(0, 8);
  console.error(`upstream failure [${ref}]:`, error);
  return { message: `${fallback} (ref ${ref})`, ref };
}

/**
 * An error this codebase raised on purpose, with text meant for the caller
 * (validation, limits, missing configuration). Anything else is upstream.
 */
export function isOwnError(error: unknown): error is Error & { expose: true } {
  return error instanceof Error && (error as Error & { expose?: boolean }).expose === true;
}

/** Marks an error message as safe to show: use only for text written here. */
export function exposeError<T extends Error>(error: T): T {
  (error as T & { expose?: boolean }).expose = true;
  return error;
}
