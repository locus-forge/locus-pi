/** Preserve the message exactly, including an empty one. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** For diagnostics, fall back to the error's description when its message is blank. */
export function describeError(error: unknown): string {
  return error instanceof Error && error.message.trim() !== "" ? error.message : String(error);
}
