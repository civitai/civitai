import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The case page's verdict actions and load: `cases.act` is the only thing between a moderator and a
 * recorded verdict, since recordVerdict itself checks no grant.
 */

const recordVerdict = vi.hoisted(() => vi.fn(async () => ({ eventId: 1, label: 'saved' })));
const retryVerdictLabel = vi.hoisted(() => vi.fn(async () => 'saved'));
const loadTargetVerdicts = vi.hoisted(() =>
  vi.fn(async () => ({
    removals: true,
    copyVerdicts: true,
    decided: false,
    verdicts: {},
    claimedWork: null,
  }))
);

const db = vi.hoisted(() => ({
  targets: [] as {
    id: number;
    state: string;
    url: string | null;
    entityType: string;
    entityId: number | null;
  }[],
  // Main-DB rows by statement: the moderator media rule's read, else the Image media read.
  rows: (sql: string): unknown[] =>
    /"withheld"/.test(sql)
      ? [
          { id: 7, withheld: true },
          { id: 8, withheld: false },
        ]
      : [
          { id: 7, url: 'held-7', type: 'image' },
          { id: 8, url: 'open-8', type: 'image' },
        ],
}));

vi.mock('$lib/server/db', async () => {
  const { capturingDb } = await import('../../../../test/capture-sql');
  return { dbRead: capturingDb([], db.rows), dbWrite: capturingDb([], db.rows) };
});
vi.mock('$env/dynamic/private', () => ({ env: {} }));
vi.mock('$lib/server/cases/cases.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  caseDataBlocked: async () => null,
}));
vi.mock('$lib/server/cases/case-detail', () => ({
  loadCaseDetail: async () => ({ targets: db.targets.map((t) => ({ ...t })) }),
}));
vi.mock('$lib/server/cases/case-steps', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  caseStepsView: async () => null,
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
    const plain = (await load(loadEvent({ 'cases.pii': true }))) as { takedownView: unknown };
    expect(plain.takedownView).toBeNull();
    expect(loadTargetVerdicts).not.toHaveBeenCalled();
    // Control: the grant brings them.
    const intake = (await load(loadEvent({ 'cases.act': true }))) as { takedownView: unknown };
    expect(intake.takedownView).not.toBeNull();
  });

  it('strips a withheld image from the page: no media, no url, no id', async () => {
    const image = { state: 'Pending', entityType: 'Image' };
    db.targets = [
      { id: 1, ...image, url: 'claimant-1', entityId: 7 },
      { id: 2, ...image, url: 'claimant-2', entityId: 8 },
    ];
    const page = (await load({
      params: { ref: REF },
      locals: { user: { id: 42 }, grants: { 'cases.act': true } },
      setHeaders: () => {},
    } as never)) as {
      detail: { targets: { id: number; url: string | null; entityId: number | null }[] };
      takedownView: { targets: Record<number, { withheld: boolean; media: unknown }> };
    };
    db.targets = [];
    expect(page.takedownView.targets[1]).toMatchObject({ withheld: true, media: null });
    expect(page.detail.targets[0]).toMatchObject({ url: null, entityId: null });
    // Control: the open image keeps its media and its row.
    expect(page.takedownView.targets[2]).toMatchObject({
      withheld: false,
      media: { id: 8, url: 'open-8' },
    });
    expect(page.detail.targets[1]).toMatchObject({ url: 'claimant-2', entityId: 8 });
  });
});
