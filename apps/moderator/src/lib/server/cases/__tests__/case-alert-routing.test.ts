import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';

const sendEmailStrict = vi.hoisted(() => vi.fn(async () => ({ messageId: 'm' })));
vi.mock('@civitai/email', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@civitai/email')>()),
  sendEmailStrict,
}));
vi.mock('../../redis', () => ({ getSysRedis: () => ({}) }));

process.env.MODERATOR_DATABASE_URL ??= 'postgres://unused@127.0.0.1:1/unused';
const { defaultCaseIntakeDeps } = await import('../case-intake-action');
const { defaultCaseTickDeps } = await import('../case-tick');
const { caseAlertTestInput } = await import('@civitai/moderation');

beforeEach(() => {
  sendEmailStrict.mockClear();
  process.env.MODERATION_ALERT_EMAIL = 'mods@example.test';
  process.env.CASE_MINOR_ALERT_CC = 'legal@example.test';
});

const sent = () => (sendEmailStrict.mock.calls as unknown as [Record<string, unknown>][])[0][0];

describe('case alert routing', () => {
  const copies = [
    [true, 'legal@example.test'],
    [false, null],
  ] as const;

  it.each(copies)("copies Legal on intake's alert when asked: %s", async (copyLegal, cc) => {
    const deps = defaultCaseIntakeDeps({
      mainDb: {} as Kysely<DB>,
      appUrl: 'https://example.test',
      systemUserId: -1,
      log: () => undefined,
    });
    await deps.alert('s', 't', { copyLegal });
    expect(sent()).toMatchObject({ to: 'mods@example.test', cc });
  });

  it.each(copies)(
    "copies Legal on a filing alert's retry when asked: %s",
    async (copyLegal, cc) => {
      await defaultCaseTickDeps({} as Kysely<DB>).filingAlert('s', 't', { copyLegal });
      expect(sent()).toMatchObject({ to: 'mods@example.test', cc });
    }
  );

  it.each(copies)('copies Legal on added information when asked: %s', async (copyLegal, cc) => {
    await defaultCaseTickDeps({} as Kysely<DB>).infoAlert('s', 't', { copyLegal });
    expect(sent()).toMatchObject({ to: 'mods@example.test', cc });
  });

  it('sends clock alerts to Moderation only', async () => {
    await defaultCaseTickDeps({} as Kysely<DB>).alert('s', 't');
    expect(sent()).toMatchObject({ to: 'mods@example.test', cc: null });
  });

  it('refuses to send when no alert address is configured', async () => {
    delete process.env.MODERATION_ALERT_EMAIL;
    await expect(defaultCaseTickDeps({} as Kysely<DB>).alert('s', 't')).rejects.toMatchObject({
      name: 'NoAlertAddress',
    });
    expect(sendEmailStrict).not.toHaveBeenCalled();
  });
});

describe('case alert test send', () => {
  // The limit is per process, so each test loads its own copy.
  const load = async () => {
    vi.resetModules();
    return (await import('../case-alert-test')).caseAlertTest;
  };

  it('sends the fixed text over the route real filing alerts take, and nothing a caller gives', async () => {
    const send = await load();
    expect(await send()).toMatchObject({ sent: true, at: expect.any(String) });
    expect(sent()).toMatchObject({
      to: 'mods@example.test',
      cc: 'legal@example.test',
      subject: 'TEST: takedown alert, please ignore',
    });
    expect(caseAlertTestInput.safeParse({ to: 'x@example.test' }).success).toBe(false);
  });

  it('reports a refused send by code, without the relay text that can name an address', async () => {
    const send = await load();
    sendEmailStrict.mockRejectedValueOnce(
      Object.assign(new Error('550 no such user mods@example.test'), {
        code: 'EENVELOPE',
        responseCode: 550,
      })
    );
    const result = await send();
    expect(result).toMatchObject({ sent: false, code: 'EENVELOPE', responseCode: 550 });
    expect(JSON.stringify(result)).not.toContain('example.test');
  });

  it('refuses a fourth send in an hour', async () => {
    const send = await load();
    for (let i = 0; i < 3; i++) await send();
    await expect(send()).rejects.toMatchObject({ status: 429 });
    expect(sendEmailStrict).toHaveBeenCalledTimes(3);
  });
});
