import { describe, expect, it, vi } from 'vitest';

vi.mock('$lib/server/db', () => ({ dbRead: {}, dbWrite: {} }));

const { actions } = await import('../[ref]/+page.server');

const forms = {
  recordRemoval: { targetId: '1', seen: 'Pending', actedAt: '2026-12-01T10:00Z', note: 'n' },
  clearRemoval: { targetId: '1', reason: 'r' },
  recordValidity: { validAt: '2026-12-01T10:00Z', note: 'n' },
  clearValidity: { reason: 'r' },
  reviewLateInfo: { seen: '1' },
  linkCase: { otherRef: 'TD-26-BBBBBB' },
  unlinkCase: { otherRef: 'TD-26-BBBBBB' },
} as const;

const run = (name: keyof typeof forms, grants: Record<string, boolean>, ref: string) =>
  actions[name]!({
    params: { ref },
    locals: { grants, user: { id: 7 } },
    request: {
      formData: async () => new Map(Object.entries(forms[name])) as unknown as FormData,
    },
  } as never) as Promise<{ status: number; data: { error: string } }>;

describe('/cases/[ref] action grants', () => {
  it.each(Object.keys(forms) as (keyof typeof forms)[])('%s needs cases.act', async (name) => {
    const refused = await run(name, { 'cases.pii': true }, 'TD-26-AAAAAA');
    expect(refused.status).toBe(403);
    expect(refused.data.error).toMatch(/needs cases\.act/);
    // With the grant, the same request gets past the gate and stops at the ref check.
    expect((await run(name, { 'cases.act': true, 'cases.pii': true }, 'not-a-ref')).status).toBe(
      404
    );
  });

  it('reviewing new information also needs cases.pii', async () => {
    const refused = await run('reviewLateInfo', { 'cases.act': true }, 'TD-26-AAAAAA');
    expect(refused.status).toBe(403);
    expect(refused.data.error).toMatch(/needs cases\.pii/);
  });
});
