/**
 * AntigravityBox — Shared Win32 helper error class.
 * Extracted into its own module so both `windows/*` and `core/platform/*`
 * share a single `Win32HelperError` prototype without circular imports.
 */
export class Win32HelperError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'Win32HelperError';
    this.code = code;
  }
}
