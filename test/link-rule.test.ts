import { describe, expect, it } from 'vitest';
import { githubUrl, httpUrl } from '../src/link-rule.js';

/** The one rule for which links are opened or shown as links, in the worker and the panel. */

describe('a link', () => {
  it('to GitHub is an https://github.com/ page with no user or password, and nothing else', () => {
    const url = 'https://github.com/acme/widgets/pull/412';
    const cases: [unknown, string | null][] = [
      [url, url],
      ['https://evil.example/acme/a/pull/1', null],
      ['http://github.com/acme/a/pull/1', null],
      ['https://github.com.evil.example/a', null],
      ['https://gist.github.com/a', null],
      ['https://x:y@github.com/a', null],
      ['data:text/html,hi', null],
      ['file:///etc/hosts', null],
      ['javascript:alert(1)', null],
      [' javascript:alert(1)', null],
      ['--help', null],
      ['not a url', null],
      [`https://github.com/${'x'.repeat(2000)}`, null],
      [42, null],
      [null, null],
    ];
    for (const [value, link] of cases)
      expect(githubUrl(value), String(value).slice(0, 40)).toBe(link);
  });

  it('elsewhere is a plain http(s) link with no user or password, and nothing else', () => {
    const cases: [unknown, string | null][] = [
      ['https://meet.google.com/abc', 'https://meet.google.com/abc'],
      ['http://zoom.us/j/1', 'http://zoom.us/j/1'],
      ['javascript:alert(1)', null],
      ['data:text/html,<b>x</b>', null],
      ['file:///etc/hosts', null],
      ['https://u:p@zoom.us/j/1', null],
      ['zoom.us/j/1', null],
      ['/j/1', null],
      [null, null],
      [3, null],
    ];
    for (const [value, link] of cases) expect(httpUrl(value), String(value)).toBe(link);
  });
});
