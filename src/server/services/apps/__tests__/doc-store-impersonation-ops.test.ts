import { describe, expect, it } from 'vitest';
import '~/__tests__/setup';
import { execSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import type { NextApiRequest } from 'next';
import { refuseImpersonatedDocOp } from '~/server/middleware/block-scope.middleware';
import { IMPERSONATION_DOC_READ_OPS } from '~/shared/constants/block-scope.constants';
import { matchStorageRoute, storageEndpointLabel } from '~/server/services/apps/doc-store-api';

const METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'];
const PATHS = [
  [],
  ['c'],
  ['_get', 'c'],
  ['c', 'k'],
  ['c', '@me'],
  ['c', '@me', 'p'],
  ['c', 'k', 'marks', 'report'],
];

describe('the document-store operation table under impersonation', () => {
  it('every operation the route serves is allowed exactly when the route itself counts it a read', () => {
    const seen = new Set<string>();
    for (const method of METHODS) {
      for (const segments of PATHS) {
        const m = matchStorageRoute(method, segments);
        if (!m || !('route' in m)) continue;
        const op = m.route.op;
        seen.add(op);
        const label = storageEndpointLabel({ method, query: { path: segments } } as never);
        const isRead = label === 'storage_read' || label === 'storage_info';
        const refusal = refuseImpersonatedDocOp({ impersonatedBy: 5 }, op);
        expect(refusal === null, `${method} /${segments.join('/')} (${op})`).toBe(isRead);
        expect(refuseImpersonatedDocOp({}, op), `${op} without the marker`).toBeNull();
      }
    }
    // The table walk reached every operation the route type names.
    expect([...seen].sort()).toEqual(
      [
        'create',
        'delete',
        'deleteMine',
        'get',
        'getMany',
        'getMine',
        'info',
        'list',
        'put',
        'putMine',
        'reportMark',
        'unreportMark',
      ].sort()
    );
  });

  it('an operation on no list, or none named, is refused', () => {
    expect(refuseImpersonatedDocOp({ impersonatedBy: 5 }, 'increment')).not.toBeNull();
    expect(refuseImpersonatedDocOp({ impersonatedBy: 5 }, undefined)).not.toBeNull();
    expect(IMPERSONATION_DOC_READ_OPS.has('import')).toBe(false);
  });
});

describe('every doc-store route', () => {
  it('is one of the known call sites, and each names its operation or names none', () => {
    const root = path.resolve(__dirname, '../../../../..');
    const out = execSync(
      "git grep --untracked -lE \"^\\s*requiredScope: *('apps:storage'|APP_STORAGE_BASE_SCOPE)\" -- src ':(exclude,glob)**/__tests__/**' ':(exclude,glob)**/*.test.ts'",
      { cwd: root, encoding: 'utf8' }
    );
    const files = out.trim().split('\n').filter(Boolean).sort();
    expect(files).toEqual(
      [
        'src/pages/api/v1/blocks/moderation/reports.ts',
        'src/pages/api/v1/blocks/storage/[[...path]].ts',
        'src/server/services/apps/doc-store-internal-route.ts',
      ].sort()
    );
    const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8');
    expect(read('src/pages/api/v1/blocks/storage/[[...path]].ts')).toContain('docOp: storageDocOp');
    expect(read('src/server/services/apps/doc-store-internal-route.ts')).toContain(
      'docOp: storageDocOp'
    );
    expect(read('src/pages/api/v1/blocks/moderation/reports.ts')).not.toContain('docOp');
  });

  it('a `from` naming another app classifies as an import; its own app classifies as the op', async () => {
    const { storageDocOp } = await import('~/server/services/apps/doc-store-api');
    const req = (from: unknown) =>
      ({ method: 'PUT', query: { path: ['c', 'k'], from } } as unknown as NextApiRequest);
    const own = { blockId: 'mine' };
    expect(storageDocOp(req('x'), own)).toBe('import');
    expect(storageDocOp(req(['mine', 'mine']), own)).toBe('import');
    expect(storageDocOp(req('mine'), own)).toBe('put');
    expect(storageDocOp(req(undefined), own)).toBe('put');
  });
});
