import { beforeEach, describe, expect, it, vi } from 'vitest';
import { KOHYA_FLAG_KEY, KOHYA_WARNING_FLAG_KEY } from '$lib/data/trainingModels';

const flipt = vi.hoisted(() => ({
  evaluate: vi.fn<(key: string) => boolean | null>(),
  initFails: false,
}));
vi.mock('@civitai/flipt', () => ({
  createFliptClient: () => ({
    ensureInitialized: async () => {
      if (flipt.initFails) throw new Error('flipt down');
    },
    isEnabledSync: (key: string) => flipt.evaluate(key),
  }),
}));
vi.mock('@civitai/flipt/context', () => ({ buildFliptContext: () => ({}) }));

import { allowedModelFlags } from './flipt';

const moderator = { id: 1, isModerator: true } as never;
const member = { id: 2, isModerator: false } as never;
const KEYS = [KOHYA_FLAG_KEY, KOHYA_WARNING_FLAG_KEY];

beforeEach(() => {
  flipt.initFails = false;
  flipt.evaluate.mockReset();
});

describe('allowedModelFlags and the Kohya warning flag', () => {
  it('leaves the warning off for a moderator when the flag does not exist', async () => {
    flipt.evaluate.mockReturnValue(null);
    expect(await allowedModelFlags(moderator, KEYS)).toEqual([KOHYA_FLAG_KEY]);
  });

  it('leaves the warning off for a moderator when Flipt is down, but keeps the other gates', async () => {
    flipt.initFails = true;
    expect(await allowedModelFlags(moderator, KEYS)).toEqual([KOHYA_FLAG_KEY]);
  });

  it('turns it on for anyone the flag enables', async () => {
    flipt.evaluate.mockImplementation((key) => key === KOHYA_WARNING_FLAG_KEY);
    expect(await allowedModelFlags(member, KEYS)).toEqual([KOHYA_WARNING_FLAG_KEY]);
  });

  it('keeps the moderator fallback for every other key', async () => {
    flipt.evaluate.mockReturnValue(null);
    expect(await allowedModelFlags(moderator, [KOHYA_FLAG_KEY])).toEqual([KOHYA_FLAG_KEY]);
    expect(await allowedModelFlags(member, [KOHYA_FLAG_KEY])).toEqual([]);
  });
});
