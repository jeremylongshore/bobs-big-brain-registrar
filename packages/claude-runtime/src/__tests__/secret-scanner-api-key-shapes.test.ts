import { describe, expect, it } from 'vitest';
import { scanForSecrets } from '../secrets/secret-scanner.js';

/**
 * API-key shapes copied from the C8 disclosure gate's api-key rule as reviewed in
 * intent-os#1004 (ops/disclosure-policy/policy.py, bead spine-c67.8). These tests
 * pin this side only; parity with the gate is not checked mechanically:
 *   - the six GitHub token prefixes are caught, including fine-grained `github_pat_`;
 *   - `sk-` / `pk-` / `xox*-` keys that carry a digit are caught;
 *   - ordinary hyphenated prose passes in the per-line view AND in the
 *     whitespace-stripped view of the newline-collapsed pass.
 *
 * Token-shaped strings are ASSEMBLED at runtime from fragments so this file
 * never holds a literal that a repository secret scanner would flag.
 */

const body = 'A1b2C3d4E5f6G7h8J9k0'.repeat(5);
const u = '_';
const h = '-';

const githubTokens = [
  { name: 'classic PAT', token: 'gh' + 'p' + u + body.slice(0, 36) },
  { name: 'OAuth', token: 'gh' + 'o' + u + body.slice(0, 36) },
  { name: 'user-to-server', token: 'gh' + 'u' + u + body.slice(0, 36) },
  { name: 'server-to-server', token: 'gh' + 's' + u + body.slice(0, 36) },
  { name: 'refresh', token: 'gh' + 'r' + u + body.slice(0, 36) },
  {
    name: 'fine-grained PAT',
    token: 'github' + u + 'pat' + u + body.slice(0, 22) + u + body.slice(22, 81),
  },
];

const hyphenKeys = [
  { name: 'sk- key', id: 'generic-api-key', token: 's' + 'k' + h + body.slice(0, 48) },
  {
    name: 'segmented sk-proj- key',
    id: 'generic-api-key',
    token: 's' + 'k' + h + 'proj' + h + body.slice(0, 40),
  },
  {
    name: 'segmented sk-ant- key',
    id: 'generic-api-key',
    token: 's' + 'k' + h + 'ant' + h + 'api03' + h + body.slice(0, 40),
  },
  { name: 'pk- key', id: 'generic-api-key', token: 'p' + 'k' + h + body.slice(0, 30) },
  {
    name: 'xoxb- token',
    id: 'slack-token',
    token: 'xo' + 'xb' + h + '1234567890' + h + body.slice(0, 24),
  },
];

const prose = [
  'Task-Based Gameplay',
  's' + 'k' + h + 'BasedGameplay',
  's' + 'k' + h + 'BasedGameplayMechanicsOverview',
  'the Task-BasedGameplayMechanicsOverview doc',
  'a risk-based approach',
  'the Ask-Me-Anything thread',
  'the desk-booking flow',
];

const ids = (text: string) => scanForSecrets(text).map((m) => m.patternId);

describe('GitHub token prefixes', () => {
  it.each(githubTokens)('flags a $name inline', ({ token }) => {
    expect(ids(`pasted ${token} by accident`)).toContain('github-token');
  });

  it.each(githubTokens)('flags a $name split across a line wrap', ({ token }) => {
    const text = `The token is ${token.slice(0, 15)}\n${token.slice(15)} and more.`;
    expect(ids(text)).toContain('github-token');
  });

  it('does not flag a snake_case identifier that merely starts github_pat_', () => {
    const identifier = 'github' + u + 'pat' + u + 'rotation_reminder_job';
    expect(ids(`the ${identifier} runs nightly`)).not.toContain('github-token');
  });

  it('does not flag a long snake_case identifier that merely starts github_pat_', () => {
    // 60+ benign characters after the prefix: a length floor alone would match.
    const identifier =
      'github' + u + 'pat' + u + 'rotation_reminder_job_for_every_fine_grained_token_owner_v2';
    expect(identifier.length - 'github_pat_'.length).toBeGreaterThanOrEqual(50);
    expect(ids(`the ${identifier} runs nightly`)).not.toContain('github-token');
  });
});

describe('hyphen-prefixed keys with a digit', () => {
  it.each(hyphenKeys)('flags a $name inline', ({ id, token }) => {
    expect(ids(`key ${token}`)).toContain(id);
  });

  it.each(hyphenKeys)('flags a $name split across a line wrap', ({ id, token }) => {
    expect(ids(`The key is ${token.slice(0, 12)}\n${token.slice(12)} and it works.`)).toContain(id);
  });

  it('flags a wrapped key that follows a word on the previous line', () => {
    const token = hyphenKeys[0]!.token;
    expect(ids(`The key is\n${token.slice(0, 12)}\n${token.slice(12)}`)).toContain(
      'generic-api-key',
    );
  });

  it('does not flag a hyphenated word whose suffix only looks like a key', () => {
    const slug = 'ta' + 's' + 'k' + h + '2024-roadmap-planning-review';
    expect(ids(`see the ${slug} notes`)).toEqual([]);
  });
});

describe('ordinary hyphenated prose', () => {
  it.each(prose)('passes the per-line view: %s', (text) => {
    expect(ids(`We discussed ${text} today.`)).toEqual([]);
  });

  it.each(prose)('passes the whitespace-stripped view: %s', (text) => {
    // A second line forces the newline-collapsed pass and its stripped view.
    expect(ids(`${text} here\nNext section covers evaluation.`)).toEqual([]);
  });

  it.each(prose)('passes when the text opens the document: %s', (text) => {
    expect(ids(`${text}\nmore`)).toEqual([]);
  });

  it('passes "Task- Based Gameplay" fragments that strip to a key-like run', () => {
    expect(ids('Task- Based Gameplay Mechanics Overview\nnext line')).toEqual([]);
    expect(ids('Ta\nsk- Based Gameplay Mechanics Overview')).toEqual([]);
  });
});

describe('API-key digit lookahead stays linear on adversarial input', () => {
  // A run of repeated prefixes with no digit made the old unbounded lookahead
  // rescan the whole remaining run at every prefix: quadratic in the length.
  // The bounded window (256 chars) keeps each attempt constant-cost.
  const run = (prefix: string): string => `${prefix}${h}`.repeat(40_000);

  it.each([['sk'], ['pk'], ['xoxb']])(
    'scans a 40k-occurrence %s- run quickly and finds nothing',
    (prefix) => {
      const text = run(prefix);
      const started = performance.now();
      const found = ids(text);
      const elapsed = performance.now() - started;
      expect(found).toEqual([]);
      expect(elapsed).toBeLessThan(2_000);
    },
  );

  it('still catches a key whose first digit sits at the end of the window', () => {
    const late = `sk${h}${'a'.repeat(255)}7${'b'.repeat(10)}`;
    expect(ids(`token ${late} end`)).toContain('generic-api-key');
  });
});
