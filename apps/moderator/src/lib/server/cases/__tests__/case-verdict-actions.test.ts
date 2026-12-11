import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The case page's verdict actions and load: `cases.act` is the only thing between a moderator and a
 * recorded verdict, since recordVerdict itself checks no grant.
 */

const recordVerdict = vi.hoisted(() => vi.fn(async () => ({ eventId: 1, label: 'saved' })));
const retryVerdictLabel = vi.hoisted(() => vi.fn(async () => 'saved'));
const loadTargetVerdicts = vi.hoisted(() =>
  vi.fn(async () => ({ takedown: true, decided: false, verdicts: {}, claimedWork: null }))
);

vi.mock('$lib/server/db', async () => {
  const { capturingDb } = await import('../../../../test/capture-sql');
  return { dbRead: capturingDb([], []), dbWrite: capturingDb([], []) };
});
vi.mock('$env/dynamic/private', () => ({ env: {} }));
vi.mock('$lib/server/cases/cases.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  caseDataBlocked: async () => null,
}));
vi.mock('$lib/server/cases/case-detail', () => ({
  loadCaseDetail: async () => ({ targets: [] }),
}));
vi.mock('$lib/server/cases/case-verdict', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  recordVerdict,
  retryVerdictLabel,
  loadTargetVerdicts,
}));

const { actions, load } = await import('../../../../routes/cases/[ref]/+page.server');

const REF = 'TD-26-ABC123';
const event = (grants: Record<string, boolean>, fields: Record<string, string>) => {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  return {
    request: { formData: async () => form },
    params: { ref: REF },
    url: new URL(`https://mod.example.test/cases/${REF}`),
    locals: { user: { id: 42 }, grants },
  } as never;
};
const VERDICT = {
  targetId: '3',
  seen: '',
  status: 'near_copy',
  resolvedReason: 'copies-specific-work',
};

beforeEach(() => {
  recordVerdict.mockClear();
  retryVerdictLabel.mockClear();
  loadTargetVerdicts.mockClear();
});

describe('case page verdict actions', () => {
  it('refuses a verdict and a label retry without cases.act', async () => {
    const pii = { 'cases.pii': true };
    expect(await actions.verdict(event(pii, VERDICT))).toMatchObject({
      status: 403,
      data: { scope: 'verdict', targetId: 3 },
    });
    expect(await actions.retryLabel(event(pii, { targetId: '3' }))).toMatchObject({ status: 403 });
    expect(recordVerdict).not.toHaveBeenCalled();
    expect(retryVerdictLabel).not.toHaveBeenCalled();
  });

  it('control: cases.act reaches the service, with what the page saw', async () => {
    await actions.verdict(event({ 'cases.act': true }, VERDICT));
    await actions.verdict(event({ 'cases.act': true }, { ...VERDICT, seen: '9' }));
    expect(await actions.retryLabel(event({ 'cases.act': true }, { targetId: '3' }))).toMatchObject(
      { scope: 'retryLabel', targetId: 3, label: 'saved' }
    );
    expect(retryVerdictLabel).toHaveBeenCalledTimes(1);
    expect(recordVerdict).toHaveBeenCalledTimes(2);
    expect(recordVerdict.mock.calls.map((c) => (c as unknown[])[2])).toEqual([
      expect.objectContaining({ verdict: 'near_copy', seen: null }),
      expect.objectContaining({ seen: 9 }),
    ]);
  });

  it('loads no verdicts for a reader without the grant', async () => {
    const loadEvent = (grants: Record<string, boolean>) =>
      ({
        params: { ref: REF },
        locals: { user: { id: 42 }, grants },
        setHeaders: () => {},
      } as never);
    const plain = (await load(loadEvent({ 'cases.pii': true }))) as { verdictView: unknown };
    expect(plain.verdictView).toBeNull();
    expect(loadTargetVerdicts).not.toHaveBeenCalled();
    // Control: the grant brings them.
    const intake = (await load(loadEvent({ 'cases.act': true }))) as { verdictView: unknown };
    expect(intake.verdictView).not.toBeNull();
  });
});
