import { beforeEach, describe, expect, it, vi } from 'vitest';

// No database: a request that got past the access check would fail here instead of returning 403.
vi.mock('$lib/server/db', () => ({ dbRead: {}, dbWrite: {} }));

const { applyGrants, canAccess, isGrantable } = await import('$lib/server/access');
const { actions } = await import('../../../routes/audit/training-data-purge/+page.server');

const PAGE = '/audit/training-data-purge';
const ADMIN = { id: 1, roles: ['moderator:admin'] };
const GRANTED = { id: 7, roles: ['moderator:mod-high-access'] };

async function actionStatus(name: 'retry' | 'confirmDeleted', user: unknown) {
  const body = new FormData();
  body.set('fileId', '1');
  try {
    await actions[name]({
      request: new Request(`http://x${PAGE}?/${name}`, { method: 'POST', body }),
      locals: { user },
      url: new URL(`http://x${PAGE}?/${name}`),
    } as never);
    return 'ran';
  } catch (e) {
    return (e as { status?: number }).status ?? 'threw';
  }
}

describe('Training Data Purge — only the super role', () => {
  beforeEach(() => applyGrants({ [PAGE]: ['moderator:mod-high-access'] }));

  it('cannot be granted to another role', () => {
    expect(isGrantable(PAGE)).toBe(false);
  });

  it('a role with a grant row reaches neither the page nor the CSV export', () => {
    expect(canAccess(GRANTED, PAGE)).toBe(false);
    expect(canAccess(GRANTED, `${PAGE}/export`)).toBe(false);
    expect(canAccess(ADMIN, PAGE)).toBe(true);
    expect(canAccess(ADMIN, `${PAGE}/export`)).toBe(true);
  });

  it('a role with a grant row cannot retry or hand-confirm', async () => {
    expect(await actionStatus('retry', GRANTED)).toBe(403);
    expect(await actionStatus('confirmDeleted', GRANTED)).toBe(403);
  });
});
