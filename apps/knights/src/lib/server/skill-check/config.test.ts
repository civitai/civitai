import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StoredSettings } from '../settings/stored';

const stored = vi.hoisted(() => ({ current: {} as StoredSettings }));
vi.mock('../settings/runtime', () => ({ storedSettings: async () => stored.current }));

import { DEFAULT_SKILL_CHECKS, skillCheckSettings } from './config';
import { skillChecks } from './runtime';

describe('skillCheckSettings', () => {
  it('is off with nothing stored, with the fixed caps', () => {
    expect(skillCheckSettings()).toEqual({
      enabled: false,
      poolCap: 500,
      maxOpen: 5000,
      serveJudged: false,
    });
  });

  it('takes the values saved on the Config page', () => {
    expect(skillCheckSettings({ inquisitorQueue: true, skillCheckServeJudged: true })).toEqual({
      ...DEFAULT_SKILL_CHECKS,
      enabled: true,
      serveJudged: true,
    });
  });
});

describe('skillChecks', () => {
  afterEach(() => {
    for (const name of [
      'KNIGHTS_INQUISITOR_QUEUE',
      'KNIGHTS_SKILL_CHECK_SERVE_JUDGED',
      'KNIGHTS_SKILL_CHECK_POOL_CAP',
      'KNIGHTS_INQUISITOR_MAX_OPEN',
    ])
      delete process.env[name];
    stored.current = {};
  });

  it('ignores KNIGHTS_* environment values', async () => {
    process.env.KNIGHTS_INQUISITOR_QUEUE = 'on';
    process.env.KNIGHTS_SKILL_CHECK_SERVE_JUDGED = 'on';
    process.env.KNIGHTS_SKILL_CHECK_POOL_CAP = '120';
    process.env.KNIGHTS_INQUISITOR_MAX_OPEN = '10';
    expect(await skillChecks()).toEqual(DEFAULT_SKILL_CHECKS);
  });
});
