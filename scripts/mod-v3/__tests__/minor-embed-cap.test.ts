import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  arg,
  DIAG_MARKER,
  diagMarker,
  locationHost,
  redirectTarget,
  reserveDiagSteps,
} from '../minor-embed';

let dir = '';
const marker = () => join(dir, 'diag-steps.json');
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));
const fresh = () => (dir = mkdtempSync(join(tmpdir(), 'diag-')));

// SEC, 2026-12-04: the step limit is counted at one fixed path, so a fresh --out cannot reset it.
describe('reserveDiagSteps', () => {
  it('starts an absent marker at 0, so 7736 steps fill the limit and the next is refused', () => {
    fresh();
    reserveDiagSteps(7736, marker());
    expect(JSON.parse(readFileSync(marker(), 'utf8'))).toEqual({ steps: 7736 });
    expect(() => reserveDiagSteps(1, marker())).toThrow('7736 steps already sent');
  });

  it('refuses a batch that would pass the limit without counting it', () => {
    fresh();
    expect(() => reserveDiagSteps(7737, marker())).toThrow('would pass its 7736-step limit');
    expect(() => readFileSync(marker(), 'utf8')).toThrow();
  });

  it('refuses on a box without the marker folder, and on an unreadable marker', () => {
    fresh();
    expect(() => reserveDiagSteps(1, join(dir, 'absent', 'diag-steps.json'))).toThrow('is missing');
    writeFileSync(marker(), JSON.stringify({ steps: 'x' }));
    expect(() => reserveDiagSteps(1, marker())).toThrow('unreadable');
  });
});

describe('diagMarker', () => {
  const inTmp = join(tmpdir(), 'x', 'remainder-steps.json');
  it('is the live marker unless overridden', () => {
    expect(diagMarker({})).toBe(DIAG_MARKER);
  });

  it('takes an override only under NODE_ENV=test and only inside the temp dir', () => {
    expect(diagMarker({ NODE_ENV: 'test', MINOR_EMBED_MARKER: inTmp })).toBe(inTmp);
    expect(() => diagMarker({ NODE_ENV: 'production', MINOR_EMBED_MARKER: inTmp })).toThrow(
      'tests only'
    );
    expect(() => diagMarker({ MINOR_EMBED_MARKER: inTmp })).toThrow('tests only');
    for (const bad of [DIAG_MARKER, tmpdir(), join(tmpdir(), '..', 'x.json'), '']) {
      expect(() => diagMarker({ NODE_ENV: 'test', MINOR_EMBED_MARKER: bad }), bad).toThrow(
        'tests only'
      );
    }
  });
});

describe('redirectTarget', () => {
  const from = 'https://image.civitai.com/base/k/w=450/k.jpeg';
  const ok = 'https://blobs-b2.civitai.com/file/blobs-managed-public/t';
  it('allows only https on the transcode host under its public path', () => {
    expect(redirectTarget(from, ok)).toBe(ok);
    for (const bad of [
      null,
      '',
      'not a url',
      ok.replace('https:', 'http:'),
      ok.replace('.com/', '.com:8443/'),
      ok.replace('https://', 'https://u:p@'),
      ok.replace('blobs-b2.civitai.com', 'blobs-b2.civitai.com.evil.example'),
      'https://blobs-b2.civitai.com@evil.example/file/blobs-managed-public/t',
      'https://blobs-b2.civitai.com/file/blobs-managed-public/../private/t',
      '/file/blobs-managed-public/t',
    ])
      expect(redirectTarget(from, bad), String(bad)).toBeUndefined();
  });

  it('records a host only, csv-safe', () => {
    expect(locationHost(from, ok)).toBe('blobs-b2.civitai.com');
    expect(locationHost(from, '/x')).toBe('image.civitai.com');
    expect(locationHost(from, null)).toBe('image.civitai.com');
    expect(locationHost('bad', 'also bad')).toBe('none');
  });
});

describe('arg', () => {
  it('refuses a flag given as the last argument or followed by another flag', () => {
    expect(() => arg('--only-ids', undefined, ['node', 's', '--only-ids'])).toThrow(
      '--only-ids needs a value'
    );
    expect(() => arg('--only-ids', undefined, ['node', 's', '--only-ids', '--steps', '2'])).toThrow(
      'needs a value'
    );
    expect(arg('--only-ids', undefined, ['node', 's', '--only-ids', '4,2'])).toBe('4,2');
    expect(arg('--only-ids', 'x', ['node', 's'])).toBe('x');
  });
});
