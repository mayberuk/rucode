// `URL.parse` and `URL.canParse` are missing before Safari 17/18, and client code ships unpolyfilled.
export function parseUrl(value: string, base?: string): URL | null {
  try {
    return new URL(value, base);
  } catch {
    return null;
  }
}

/** The origin of an http(s) address, or null for anything else. */
export function httpOrigin(value: string): string | null {
  const url = parseUrl(value);
  return url?.protocol === "http:" || url?.protocol === "https:" ? url.origin : null;
}

export function isWebUrl(value: string): boolean {
  return httpOrigin(value) !== null;
}
