import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ORCHESTRATOR_BLOCKED_REASON_LABELS,
  orchestratorBlockedReasonLabel,
} from '../orchestrator-blocked-reason';

describe('orchestratorBlockedReasonLabel', () => {
  it.each([
    ['MatureContent', 'Mature content'],
    ['nsfwCapped', "Over the request's rating cap"],
    ['tos', 'Terms of service'],
    ['Child Sexual - Realistic', 'Sexual content involving a minor (realistic)'],
  ])('names %s for a moderator', (code, label) => {
    expect(orchestratorBlockedReasonLabel(code)).toBe(label);
  });

  it('shows a code it does not know as written', () => {
    expect(orchestratorBlockedReasonLabel('SomethingNew')).toBe('SomethingNew');
  });

  // An inherited key is not a known code: `toString` must not turn into a function's source text.
  it('does not read a prototype key as a label', () => {
    expect(orchestratorBlockedReasonLabel('toString')).toBe('toString');
    expect(orchestratorBlockedReasonLabel('constructor')).toBe('constructor');
  });

  it('labels every code the main app explains to owners', () => {
    // BLOCKED_REASONS lives in the main app, which this package cannot import, so its keys are read
    // from the source: a code added there without a label here turns this red.
    const source = readFileSync(
      join(import.meta.dirname, '../../../../src/shared/orchestrator/workflow-data.ts'),
      'utf8'
    );
    const constant = (name: string) =>
      new RegExp(`const ${name} = '([^']+)'`).exec(source)?.[1] ?? `<unresolved ${name}>`;
    const body = /const BLOCKED_REASONS[^=]*= \{\n([\s\S]*?)\n\};/.exec(source)?.[1] ?? '';
    const ownerFacing = [...body.matchAll(/^ {2}(?:'([^']+)'|\[(\w+)\]|(\w+)):/gm)].map(
      ([, quoted, computed, bare]) => quoted ?? (computed ? constant(computed) : bare)
    );
    // The parse found the table, including its computed keys.
    expect(ownerFacing).toEqual(
      expect.arrayContaining(['MatureContent', 'nsfwCapped', 'privateGen'])
    );
    // `pendingRating` is derived by the generator without an entry there.
    ownerFacing.push('pendingRating');
    expect(ownerFacing.filter((c) => !(c in ORCHESTRATOR_BLOCKED_REASON_LABELS))).toEqual([]);
  });
});
