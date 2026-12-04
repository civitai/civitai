import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { arg, reserveDiagSteps } from '../minor-embed';

let dir = '';
const marker = () => join(dir, 'diag-steps.json');
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));
const fresh = () => (dir = mkdtempSync(join(tmpdir(), 'diag-')));

// SEC, 2026-12-04: the 3-step limit is counted at one fixed path, so a fresh --out cannot reset it.
describe('reserveDiagSteps', () => {
  it('seeds an absent marker at the one step the first probe sent, so a 2-step re-probe fills the limit', () => {
    fresh();
    reserveDiagSteps(2, marker());
    expect(JSON.parse(readFileSync(marker(), 'utf8'))).toEqual({ steps: 3 });
    expect(() => reserveDiagSteps(1, marker())).toThrow('3 steps already sent');
  });

  it('refuses a batch that would pass the limit without counting it', () => {
    fresh();
    writeFileSync(marker(), JSON.stringify({ steps: 2 }));
    expect(() => reserveDiagSteps(2, marker())).toThrow('would pass its 3-step limit');
    expect(JSON.parse(readFileSync(marker(), 'utf8'))).toEqual({ steps: 2 });
  });

  it('refuses on a box without the marker folder, and on an unreadable marker', () => {
    fresh();
    expect(() => reserveDiagSteps(1, join(dir, 'absent', 'diag-steps.json'))).toThrow('is missing');
    writeFileSync(marker(), JSON.stringify({ steps: 'x' }));
    expect(() => reserveDiagSteps(1, marker())).toThrow('unreadable');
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
