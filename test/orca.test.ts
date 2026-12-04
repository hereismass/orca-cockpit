import { describe, expect, it } from 'vitest';
import { orcaProjects } from '../src/lib/orca.js';

/**
 * Which of Orca's projects Review and Start work take for a repository's clone on this Mac: one
 * rule, read as Orca reads its own projects.
 */

const GIT = {
  id: 'repo-widgets',
  path: '/demo/widgets',
  displayName: 'widgets',
  kind: 'git',
  gitRemoteIdentity: { canonicalKey: 'github.com/acme/widgets', remoteName: 'origin' },
};

describe("Orca's projects", () => {
  it.each<[string, Record<string, unknown>, boolean]>([
    ['takes a git project on this Mac', GIT, true],
    ['takes one with no kind, which Orca reads as git', { ...GIT, kind: undefined }, true],
    ['leaves out a folder', { ...GIT, kind: 'folder' }, false],
    ['leaves out a kind Orca does not name', { ...GIT, kind: 'svn' }, false],
    ['leaves out one on a host Orca reaches over SSH', { ...GIT, connectionId: 'ssh-box' }, false],
    [
      'takes one with an empty connection, which Orca reads as this Mac',
      { ...GIT, connectionId: '' },
      true,
    ],
    ['takes one with a blank connection', { ...GIT, connectionId: '  ' }, true],
    ['leaves out one whose connection is not text', { ...GIT, connectionId: 7 }, false],
  ])('%s', (_, repo, taken) => {
    const found = orcaProjects({ ok: true, body: { ok: true, result: { repos: [repo] } } });
    expect(found?.map((p) => p.id)).toEqual(taken ? ['repo-widgets'] : []);
  });

  it('reads the project, and says when Orca gave no list', () => {
    expect(orcaProjects({ ok: true, body: { repos: [GIT] } })).toEqual([
      {
        id: 'repo-widgets',
        path: '/demo/widgets',
        name: 'widgets',
        remote: 'origin',
        key: 'github.com/acme/widgets',
      },
    ]);
    expect(orcaProjects({ ok: true, body: { ok: true, result: {} } })).toBeNull();
    expect(orcaProjects({ ok: false, message: 'Orca is not running', timedOut: false })).toBeNull();
  });
});
