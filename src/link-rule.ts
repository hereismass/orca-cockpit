/**
 * Which links cockpit opens, or shows as links: the worker, the collectors and the panel apply
 * the same rule. Pull requests, mail, events and tasks carry other people's words, so anything
 * else is shown as text and never opened. No imports: the panel's bundle takes it as it is.
 */

/** A URL as `new URL` reads it, or null. */
function parse(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > 2000) return null;
  try {
    return new URL(value.trim());
  } catch {
    return null;
  }
}

/**
 * The URL if it is a page on `https://github.com/`, with no user or password in it; else null.
 * Links come from GitHub and Orca, and agents can set Orca's.
 */
export function githubUrl(value: unknown): string | null {
  const url = parse(value);
  if (url === null || url.protocol !== 'https:' || url.host !== 'github.com') return null;
  return url.username === '' && url.password === '' ? url.href : null;
}

/** The URL if it is a plain http(s) link, with no user or password in it; else null. */
export function httpUrl(value: unknown): string | null {
  const url = parse(value);
  if (url === null || (url.protocol !== 'https:' && url.protocol !== 'http:')) return null;
  return url.username === '' && url.password === '' ? url.href : null;
}
