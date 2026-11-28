/** the characters of a version's name (the server allows as many) */
export const MAX_VERSION_NAME = 100;

/** A name as it is kept: control characters made spaces, trimmed, at most 100 characters; null when nothing is left. */
export function versionName(typed: string): string | null {
  // eslint-disable-next-line no-control-regex
  const name = [...typed.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim()].slice(0, MAX_VERSION_NAME).join("").trim();
  return name || null;
}
