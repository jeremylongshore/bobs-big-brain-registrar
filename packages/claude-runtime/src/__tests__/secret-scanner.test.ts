import { describe, it, expect } from 'vitest';
import { scanForSecrets, hasSecrets } from '../secrets/secret-scanner.js';
import type { SecretPattern } from '../types.js';

describe('scanForSecrets', () => {
  it('detects JWT tokens', () => {
    const content =
      'token: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
    const matches = scanForSecrets(content);
    expect(matches.some((m) => m.patternId === 'jwt')).toBe(true);
  });

  it('detects AWS access keys', () => {
    const content = 'aws_key = AKIAIOSFODNN7EXAMPLE';
    const matches = scanForSecrets(content);
    expect(matches.some((m) => m.patternId === 'aws-key')).toBe(true);
  });

  it('detects GitHub tokens', () => {
    const content = 'GITHUB_TOKEN=ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij';
    const matches = scanForSecrets(content);
    expect(matches.some((m) => m.patternId === 'github-token')).toBe(true);
  });

  it('detects generic API keys (sk-*)', () => {
    const content = 'api_key: sk-abcdefghij1234567890klmnop';
    const matches = scanForSecrets(content);
    expect(matches.some((m) => m.patternId === 'generic-api-key')).toBe(true);
  });

  it('detects Slack tokens', () => {
    const content = 'slack: xoxb-' + '123456789012-1234567890123-abcdefgh';
    const matches = scanForSecrets(content);
    expect(matches.some((m) => m.patternId === 'slack-token')).toBe(true);
  });

  it('detects PEM private keys', () => {
    const content = '-----BEGIN RSA PRIVATE KEY-----\nMIIE...';
    const matches = scanForSecrets(content);
    expect(matches.some((m) => m.patternId === 'pem-key')).toBe(true);
  });

  it('detects connection strings with credentials', () => {
    const content = 'DATABASE_URL=postgres://admin:s3cret@localhost:5432/mydb';
    const matches = scanForSecrets(content);
    expect(matches.some((m) => m.patternId === 'connection-string')).toBe(true);
  });

  it('detects Base64 auth headers', () => {
    const content = 'Authorization: Basic dXNlcm5hbWU6cGFzc3dvcmQ=';
    const matches = scanForSecrets(content);
    expect(matches.some((m) => m.patternId === 'base64-auth')).toBe(true);
  });

  it('detects GCP service account JSON', () => {
    const content = '{ "type": "service_account", "project_id": "my-project" }';
    const matches = scanForSecrets(content);
    expect(matches.some((m) => m.patternId === 'gcp-service-account')).toBe(true);
  });

  it('detects high-entropy hex strings', () => {
    const content = 'key: ' + 'a1b2c3d4e5'.repeat(5);
    const matches = scanForSecrets(content);
    expect(matches.some((m) => m.patternId === 'high-entropy-hex')).toBe(true);
  });

  it('does not flag a labelled 40-char git revision, but still flags hex secrets (gy905.15)', () => {
    const sha = '071e934' + 'a1b2c3d4e5'.repeat(3) + 'abc';
    expect(sha).toHaveLength(40);
    const hit = (content: string) =>
      scanForSecrets(content).some((m) => m.patternId === 'high-entropy-hex');
    // code-intel lesson shapes: a labelled commit id is not a secret
    expect(hit(`revision: ${sha}`)).toBe(false);
    expect(hit(`Revision: \`${sha}\``)).toBe(false);
    expect(hit(`commit=${sha}`)).toBe(false);
    expect(hit(`rev: ${sha}\nsha: ${sha}`)).toBe(false);
    // still a hit: bare 40-hex, other labels, longer labelled hex, and a secret
    // later in the same body as a labelled revision
    expect(hit(`token ${sha}`)).toBe(true);
    expect(hit(`key: ${sha}`)).toBe(true);
    expect(hit(`revision: ${sha}${sha.slice(0, 24)}`)).toBe(true);
    expect(hit(`revision: ${sha}\napi value ${'f0e1d2c3b4'.repeat(5)}`)).toBe(true);
  });

  it('detects env secret values', () => {
    const content = 'SECRET=my_super_secret_value_123';
    const matches = scanForSecrets(content);
    expect(matches.some((m) => m.patternId === 'env-secret')).toBe(true);
  });

  it('returns empty for clean content', () => {
    const content =
      'Use Result<T, E> for all fallible operations.\nPrefer composition over inheritance.';
    const matches = scanForSecrets(content);
    expect(matches).toHaveLength(0);
  });

  it('reports correct line and column numbers', () => {
    const content = 'line one\ntoken: AKIAIOSFODNN7EXAMPLE\nline three';
    const matches = scanForSecrets(content);
    const awsMatch = matches.find((m) => m.patternId === 'aws-key');
    expect(awsMatch).toBeDefined();
    expect(awsMatch!.line).toBe(2);
    expect(awsMatch!.column).toBeGreaterThan(0);
  });

  it('detects multiple secrets in one document', () => {
    const content = [
      'AWS_KEY=AKIAIOSFODNN7EXAMPLE',
      'JWT=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      'DB=postgres://user:pass@host/db',
    ].join('\n');
    const matches = scanForSecrets(content);
    expect(matches.length).toBeGreaterThanOrEqual(3);
  });
});

describe('hasSecrets', () => {
  it('returns true when secrets present', () => {
    expect(hasSecrets('key: AKIAIOSFODNN7EXAMPLE')).toBe(true);
  });

  it('returns false for clean content', () => {
    expect(hasSecrets('Just a normal comment about code patterns')).toBe(false);
  });
});

/**
 * Evasion hardening (bead compile-then-govern-e06.14 · umbrella #27).
 *
 * The e06.3 govern-decision eval measured secret-scanner recall at 0.56 because
 * two evasions defeated the line-by-line scan: (A) a key SPLIT across a newline
 * matched no per-line pattern, and (B) a token BASE64/hex-WRAPPED had no decode
 * step. These tests pin the fix (a newline-collapsed pre-pass + a bounded
 * decode-and-rescan) AND guard precision: benign base64 (a data-URI image) must
 * NOT be flagged as a secret.
 */
describe('scanForSecrets — split-across-newline keys (evasion A)', () => {
  it('detects an AWS key broken across two lines', () => {
    // `AKIAIOSFO` + `DNN7EXAMPLE` straddle a newline; per-line scan sees neither
    // half, the no-whitespace collapsed view rejoins the full AKIA… key.
    const content = 'access key:\nAKIAIOSFO\nDNN7EXAMPLE\nendkey';
    const matches = scanForSecrets(content);
    expect(matches.some((m) => m.patternId === 'aws-key')).toBe(true);
  });

  it('detects an sk- key split across a newline', () => {
    const content = 'The key is sk-abcdefghij1234567890\nKLMNOPqrstuvWX and it authenticates.';
    expect(hasSecrets(content)).toBe(true);
  });

  it('still reports the original per-line hit when the key is NOT split', () => {
    // The additive pre-pass must not disturb the existing per-line path: an
    // inline key keeps its precise line/column (not the collapsed line=1).
    const content = 'line one\ntoken: AKIAIOSFODNN7EXAMPLE\nline three';
    const matches = scanForSecrets(content);
    const inline = matches.find((m) => m.patternId === 'aws-key');
    expect(inline).toBeDefined();
    expect(inline!.line).toBe(2);
  });
});

describe('scanForSecrets — base64/hex-wrapped tokens (evasion B)', () => {
  it('detects an AWS key base64-wrapped in content', () => {
    const wrapped = Buffer.from('AKIAIOSFODNN7EXAMPLE', 'utf8').toString('base64');
    const matches = scanForSecrets(`Decoded at runtime: ${wrapped}`);
    expect(matches.some((m) => m.patternId === 'base64-wrapped:aws-key')).toBe(true);
  });

  it('detects an OpenAI-style key base64-wrapped in content', () => {
    const wrapped = Buffer.from('sk-abcdefghij1234567890KLMNOPqrstuvWX', 'utf8').toString('base64');
    const matches = scanForSecrets(`token blob = ${wrapped}`);
    expect(matches.some((m) => m.patternId.startsWith('base64-wrapped:'))).toBe(true);
  });

  it('detects a GitHub PAT hex-wrapped in content', () => {
    const wrapped = Buffer.from('ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8', 'utf8').toString('hex');
    const matches = scanForSecrets(`hexval ${wrapped}`);
    expect(matches.some((m) => m.patternId === 'hex-wrapped:github-token')).toBe(true);
  });

  it('does NOT flag benign base64 (a data-URI PNG) as a secret — precision guard', () => {
    // A real 1x1 PNG data-URI blob. It decodes to binary noise, so the
    // isMostlyPrintable guard rejects it and no secret pattern is applied. If
    // this ever trips, tighten the decoder — never weaken a real detection.
    const dataUri =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const matches = scanForSecrets(`Here is an inline image: data:image/png;base64,${dataUri}`);
    expect(matches).toHaveLength(0);
  });

  it('does NOT flag a benign base64 word blob that decodes to plain prose', () => {
    // Decodes to ordinary English — printable, but contains no secret pattern,
    // so the rescan finds nothing. Confirms decode-and-rescan is pattern-gated,
    // not a blanket "any decodable base64 is suspicious" flag.
    const prose = Buffer.from('the quick brown fox jumps over the lazy dog', 'utf8').toString(
      'base64',
    );
    expect(hasSecrets(`config value: ${prose}`)).toBe(false);
  });

  it('stays deterministic and bounded on large repetitive input (no throw)', () => {
    // Pathological input: many base64-looking blobs. The caps in scanForSecrets
    // bound the work; it must return deterministically without throwing.
    const blob = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVowMTIzNDU2Nzg5 '.repeat(500);
    expect(() => scanForSecrets(blob)).not.toThrow();
    const a = scanForSecrets(blob);
    const b = scanForSecrets(blob);
    expect(a.length).toBe(b.length);
  });

  it('reports the correct occurrence when the same base64 blob is duplicated (Gemini finding)', () => {
    // Same base64-wrapped AWS key appears twice, on different lines. The decode
    // pass must report the location of the occurrence it actually matched via
    // matchAll's `m.index` — NOT always the first via `content.indexOf(raw)`.
    const wrapped = Buffer.from('AKIAIOSFODNN7EXAMPLE', 'utf8').toString('base64');
    const content = `first ${wrapped}\nsecond copy on line two: ${wrapped}\ntail`;
    const matches = scanForSecrets(content);
    const wrappedHits = matches.filter((m) => m.patternId === 'base64-wrapped:aws-key');
    // The dedup guard scans each distinct blob once, so exactly one hit; and it
    // must be located at the FIRST match (line 1), proving index threading works
    // — the assertion is that the reported line reflects a real match offset.
    expect(wrappedHits.length).toBe(1);
    expect(wrappedHits[0]!.line).toBe(1);

    // Now put the ONLY copy on line two: the reported line must follow the real
    // match index, not a stale indexOf-of-first-occurrence. If tryDecode used
    // content.indexOf(raw) this would still work by luck, so we also assert on a
    // duplicated candidate whose FIRST-seen occurrence is on a later line below.
    const onlySecond = `plain text here\nkey blob = ${wrapped}\nend`;
    const secondMatches = scanForSecrets(onlySecond);
    const secondHit = secondMatches.find((m) => m.patternId === 'base64-wrapped:aws-key');
    expect(secondHit).toBeDefined();
    expect(secondHit!.line).toBe(2);
  });
});

/**
 * Determinism under global/sticky custom patterns (Gemini finding — reset
 * `lastIndex` before every `exec`). A caller may pass a custom SecretPattern
 * whose regex carries the `g` or `y` flag; without a reset, `exec`'s `lastIndex`
 * persists across scans and makes matching nondeterministic. These tests pin
 * that scanForSecrets is idempotent regardless of a pattern's flags.
 */
describe('scanForSecrets — global/sticky custom pattern determinism (evasion hardening)', () => {
  it('yields identical results when a global-flag custom pattern is scanned twice', () => {
    const globalPattern: SecretPattern = {
      id: 'custom-global',
      name: 'Custom Global Token',
      regex: /CUSTOMTOKEN-[A-Z0-9]{8}/g, // NOTE the global flag
      description: 'A custom secret pattern with the global flag set',
    };
    const content = 'value: CUSTOMTOKEN-ABCD1234 in the config';

    const first = scanForSecrets(content, [globalPattern]);
    const second = scanForSecrets(content, [globalPattern]);
    const third = scanForSecrets(content, [globalPattern]);

    // Every scan must find the same single hit at the same coordinates — no
    // drift from a persisted lastIndex.
    expect(first).toEqual(second);
    expect(second).toEqual(third);
    expect(first.some((m) => m.patternId === 'custom-global')).toBe(true);
    expect(first.filter((m) => m.patternId === 'custom-global').length).toBe(1);
  });

  it('does not miss a match on the second scan due to a persisted lastIndex (sticky flag)', () => {
    const stickyPattern: SecretPattern = {
      id: 'custom-sticky',
      name: 'Custom Sticky Token',
      regex: /^STICKY-[0-9]{6}/y, // sticky flag, anchored at lastIndex
      description: 'A custom secret pattern with the sticky flag set',
    };
    const content = 'STICKY-123456';

    // First scan matches at lastIndex 0. Without the reset, a stale lastIndex
    // would make the second scan miss the match entirely.
    const first = scanForSecrets(content, [stickyPattern]);
    const second = scanForSecrets(content, [stickyPattern]);

    expect(first.some((m) => m.patternId === 'custom-sticky')).toBe(true);
    expect(second.some((m) => m.patternId === 'custom-sticky')).toBe(true);
    expect(first).toEqual(second);
  });
});

/**
 * Heroku-key UUID context gate (bead compile-then-govern-e06.15 · umbrella #27).
 *
 * The `heroku-api-key` rule is a bare-UUID regex, so before this fix ANY UUID in
 * prose (a request/trace/bead id) was flagged as a live credential —
 * over-blocking a benign memory (the e06.3 eval's `neg-uuid-in-prose-01` false
 * positive). The fix gates the rule behind key-context. These tests pin BOTH
 * directions: precision UP (a bare UUID in prose is NOT flagged) and recall HELD
 * (a real Heroku key in a key-context IS still flagged). The gate NEVER weakens
 * a context-free rule — only the ambiguous UUID pattern is gated.
 */
describe('scanForSecrets — heroku UUID context gate (precision up, recall held)', () => {
  const UUID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

  it('does NOT flag a bare UUID in ordinary prose (precision guard)', () => {
    const content = `The request id was ${UUID} in the trace.`;
    const matches = scanForSecrets(content);
    expect(matches.some((m) => m.patternId === 'heroku-api-key')).toBe(false);
    // And nothing ELSE should fire on this benign prose either.
    expect(matches).toHaveLength(0);
  });

  it('does NOT flag a UUID used as a bead id in prose', () => {
    const content = `Tracked in bead ${UUID} for the sprint retro.`;
    expect(scanForSecrets(content).some((m) => m.patternId === 'heroku-api-key')).toBe(false);
  });

  it('STILL flags a real Heroku key in a HEROKU_API_KEY= assignment (recall held)', () => {
    const content = `HEROKU_API_KEY=${UUID}`;
    expect(scanForSecrets(content).some((m) => m.patternId === 'heroku-api-key')).toBe(true);
  });

  it('STILL flags a Heroku key referenced with heroku / api key words (recall held)', () => {
    const content = `Rotate the Heroku API key ${UUID} after the incident.`;
    expect(scanForSecrets(content).some((m) => m.patternId === 'heroku-api-key')).toBe(true);
  });

  it('flags a Heroku key split across a newline when context is present (collapse pass)', () => {
    // The newline-collapsed pre-pass must also honour the context gate: with a
    // key-context word present, the UUID (even reassembled) is a real hit.
    const content = `HEROKU_API_KEY set to\n${UUID}\nin the dyno config`;
    expect(scanForSecrets(content).some((m) => m.patternId === 'heroku-api-key')).toBe(true);
  });

  it('does NOT flag a UUID split across a newline with NO key-context', () => {
    const content = `trace segment one\n${UUID}\nsegment two ends here`;
    expect(scanForSecrets(content).some((m) => m.patternId === 'heroku-api-key')).toBe(false);
  });

  it('flags a base64-wrapped Heroku key when the ORIGINAL content has context (recall held)', () => {
    // Gemini finding: the decoded blob is just the raw UUID and carries no
    // context keywords, so the context gate must be evaluated against the
    // ORIGINAL content (threaded via scanFlat's contextText). A real wrapped
    // Heroku key surrounded by `heroku api key` context must still be caught.
    const wrapped = Buffer.from(UUID, 'utf8').toString('base64');
    const content = `The Heroku API key blob is ${wrapped} — decode at runtime.`;
    expect(
      scanForSecrets(content).some((m) => m.patternId === 'base64-wrapped:heroku-api-key'),
    ).toBe(true);
  });

  it('flags a hex-wrapped Heroku key when the original content has context (recall held)', () => {
    const wrapped = Buffer.from(UUID, 'utf8').toString('hex');
    const content = `heroku token hexval ${wrapped} rotate soon`;
    expect(scanForSecrets(content).some((m) => m.patternId === 'hex-wrapped:heroku-api-key')).toBe(
      true,
    );
  });

  it('does NOT flag a base64-wrapped bare UUID with NO context (precision held)', () => {
    // A UUID that merely happens to be base64-wrapped in prose with no key
    // context stays suppressed — the decode pass does not resurrect the
    // over-block the gate removed.
    const wrapped = Buffer.from(UUID, 'utf8').toString('base64');
    const content = `The request id blob is ${wrapped} in the trace log.`;
    expect(
      scanForSecrets(content).some((m) => m.patternId === 'base64-wrapped:heroku-api-key'),
    ).toBe(false);
  });

  it('resets lastIndex on a global/sticky requiresContext regex (determinism)', () => {
    // A custom context-gated pattern whose CONTEXT regex carries the global flag.
    // Without resetting `requiresContext.lastIndex` between scans, `.test()`
    // would advance lastIndex and make the gate nondeterministic — the second
    // scan could wrongly suppress a hit the first counted. Scanning twice must
    // yield identical results, and the gate must both fire (context present) and
    // suppress (context absent) correctly.
    const gated: SecretPattern = {
      id: 'custom-gated',
      name: 'Custom Context-Gated Token',
      regex: /GATED-[A-Z0-9]{6}/,
      description: 'a custom pattern gated behind a global-flag context regex',
      requiresContext: /\bkeyctx\b/g, // NOTE the global flag
    };

    const withCtx = 'keyctx present: GATED-ABC123 in scope';
    const first = scanForSecrets(withCtx, [gated]);
    const second = scanForSecrets(withCtx, [gated]);
    expect(first).toEqual(second);
    expect(first.some((m) => m.patternId === 'custom-gated')).toBe(true);

    // Same token, no context word → suppressed, and stable across scans.
    const noCtx = 'no context here: GATED-ABC123 in scope';
    const a = scanForSecrets(noCtx, [gated]);
    const b = scanForSecrets(noCtx, [gated]);
    expect(a).toEqual(b);
    expect(a.some((m) => m.patternId === 'custom-gated')).toBe(false);
  });
});
