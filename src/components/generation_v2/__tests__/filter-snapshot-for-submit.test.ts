import { describe, expect, it } from 'vitest';
import { filterSnapshotForSubmit } from '~/components/generation_v2/utils';

describe('filterSnapshotForSubmit', () => {
  // A submit or price check that reaches a server of the release before base models selects by
  // `ecosystem`; without it, a family with no checkpoint runs that server's default model.
  it('sends the base model with the ecosystem key the previous release reads', () => {
    expect(filterSnapshotForSubmit({ workflow: 'txt2vid', baseModel: 'Kling' })).toMatchObject({
      baseModel: 'Kling',
      ecosystem: 'Kling',
    });
  });
});
