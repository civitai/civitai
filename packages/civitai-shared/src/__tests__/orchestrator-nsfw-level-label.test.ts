import { describe, expect, it } from 'vitest';
import { orchestratorNsfwLevelLabel } from '../orchestrator-nsfw-level';

describe('a scan level as moderators read it', () => {
  it('labels a level however the API cases it, and reads `na` and none as unrated', () => {
    expect(orchestratorNsfwLevelLabel('PG13')).toBe('PG-13');
    expect(orchestratorNsfwLevelLabel('x')).toBe('X');
    expect(orchestratorNsfwLevelLabel('NA')).toBeNull();
    expect(orchestratorNsfwLevelLabel(null)).toBeNull();
    expect(orchestratorNsfwLevelLabel('Weird')).toBe('Weird');
  });
});
