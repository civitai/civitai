import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredSettings } from '$lib/server/settings/stored';

const stored = vi.hoisted(() => ({ current: {} as StoredSettings }));
const runHarvestJob = vi.hoisted(() => vi.fn());

vi.mock('$lib/server/db', () => ({ db: {} }));
vi.mock('$lib/server/jobs-auth', () => ({ isJobRequest: () => true }));
vi.mock('$lib/server/trials/harvest.service', () => ({ runHarvestJob }));
vi.mock('$lib/server/settings/runtime', () => ({ storedSettings: async () => stored.current }));

const { POST } = await import('./+server');

const run = () => POST({ request: new Request('http://knights.test/api/jobs/harvest') } as never);

describe('the harvest job', () => {
  beforeEach(() => {
    runHarvestJob.mockReset().mockResolvedValue({ ok: true });
    stored.current = {};
    delete process.env.KNIGHTS_HIDDEN_CHECK_PROBATION_SHARE;
  });
  afterEach(() => {
    delete process.env.KNIGHTS_HIDDEN_CHECK_PROBATION_SHARE;
  });

  it('passes the probation share to the job, 0 when unset', async () => {
    await run();
    process.env.KNIGHTS_HIDDEN_CHECK_PROBATION_SHARE = '0.25';
    await run();
    expect(runHarvestJob.mock.calls.map((call) => call[1].probationShare)).toEqual([0, 0.25]);
  });

  it('reads the probation share saved on the Config page on every run, over the environment', async () => {
    process.env.KNIGHTS_HIDDEN_CHECK_PROBATION_SHARE = '0.25';
    stored.current = { hiddenCheckProbationShare: 0.4 };
    await run();
    stored.current = { hiddenCheckProbationShare: 0 };
    await run();
    expect(runHarvestJob.mock.calls.map((call) => call[1].probationShare)).toEqual([0.4, 0]);
  });
});
