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
    // The keys of BLOCKED_REASONS in src/shared/orchestrator/workflow-data.ts, plus the derived
    // `pendingRating`. A new one there should get a label here too.
    const ownerFacing = [
      'ChildReference',
      'Bestiality',
      'Child Sexual - Anime',
      'Child Sexual - Realistic',
      'NsfwLevel',
      'NSFWLevel',
      'NSFWLevelSourceImageRestricted',
      'nsfwCapped',
      'privateGen',
      'siteRestricted',
      'MatureContent',
      'canUpgrade',
      'membershipRequired',
      'pendingRating',
    ];
    expect(ownerFacing.filter((c) => !(c in ORCHESTRATOR_BLOCKED_REASON_LABELS))).toEqual([]);
  });
});
