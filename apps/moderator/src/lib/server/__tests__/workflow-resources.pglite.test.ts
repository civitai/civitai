import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshPglite } from '../../../test/pglite';
import type { GeneratedWorkflow, WorkflowResource } from '../user-workflows.service';
import { pgliteDialect } from './abuse-detection-pglite.harness';

const { dbHandle, deniedPages } = vi.hoisted(() => ({
  dbHandle: { current: null as unknown },
  deniedPages: new Set<string>(),
}));

vi.mock('$lib/server/db', () => ({
  get dbRead() {
    if (!dbHandle.current) throw new Error('the pglite client was not installed for this test');
    return dbHandle.current;
  },
  dbWrite: {},
}));
vi.mock('$lib/server/access', () => ({
  canAccess: (_user: unknown, path: string) => !deniedPages.has(path),
}));
vi.mock('../axiom', () => ({ logToAxiom: vi.fn(async () => undefined) }));
vi.mock('../redis', async () => (await import('../../../test/orchestrator-sign-in')).redisModule);
const { hubAnswer, ORCHESTRATOR, orchestratorJwt, signIn, signInEnv, signOutAll } = await import(
  '../../../test/orchestrator-sign-in'
);

signInEnv();
process.env.ORCHESTRATOR_ACCESS_TOKEN = 'test-token';

const { nameWorkflowResources } = await import('../workflow-resources.service');
const { GET } = await import('../../../routes/api/user-workflows/[userId]/+server');

let db: PGlite;
let statements = 0;

beforeEach(async () => {
  db = await freshPglite();
  await db.exec(`
    CREATE TABLE "Model" (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE "ModelVersion" (id INTEGER PRIMARY KEY, "modelId" INTEGER NOT NULL, name TEXT NOT NULL, "baseModel" TEXT);
    INSERT INTO "Model" (id, name) VALUES (1, 'Base Model'), (2, 'Style LoRA');
    INSERT INTO "ModelVersion" (id, "modelId", name) VALUES (101, 1, 'v1.0'), (202, 2, 'v2');
  `);
  statements = 0;
  dbHandle.current = new Kysely({
    dialect: pgliteDialect(db, { onQuery: () => (statements += 1) }),
  });
});

afterEach(async () => {
  deniedPages.clear();
  dbHandle.current = null;
  await db.close();
});

const ref = (over: Partial<WorkflowResource>): WorkflowResource => ({
  versionId: null,
  air: null,
  name: null,
  strength: null,
  model: null,
  ...over,
});

const workflow = (id: string, resources: WorkflowResource[]) =>
  ({ id, resources } as unknown as GeneratedWorkflow);

describe('nameWorkflowResources', () => {
  it('names every version on a page with one query, linking each to its version', async () => {
    const named = await nameWorkflowResources([
      workflow('a', [
        ref({ versionId: 101, strength: 0.8 }),
        ref({ air: 'urn:air:x:lora:orchestrator:e@5' }),
      ]),
      workflow('b', [ref({ versionId: 202 }), ref({ versionId: 999 })]),
    ]);

    expect(statements).toBe(1);
    expect(named[0].resources[0].model).toEqual({
      id: 1,
      name: 'Base Model',
      versionName: 'v1.0',
      url: 'https://civitai.red/models/1?modelVersionId=101',
    });
    expect(named[1].resources[0].model).toMatchObject({ name: 'Style LoRA', versionName: 'v2' });
    // A version that no longer exists, and a resource with no civitai version, stay listed unnamed.
    expect(named[1].resources[1]).toEqual(ref({ versionId: 999 }));
    expect(named[0].resources[1].model).toBeNull();
  });
});

describe('/api/user-workflows resource names', () => {
  const fetchMock = vi.fn();
  const MODERATOR = 1;
  beforeEach(() => {
    signOutAll();
    signIn(MODERATOR);
    fetchMock.mockReset().mockImplementation(
      async (url: string) =>
        hubAnswer(String(url), MODERATOR) ??
        ({
          ok: true,
          status: 200,
          json: async () => ({
            items: [
              { id: '5-20260818171734275', metadata: { resources: [{ id: 101 }] }, steps: [] },
            ],
            next: null,
          }),
        } as Response)
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => vi.unstubAllGlobals());

  const call = async (search = '') => {
    const res = (await GET({
      params: { userId: '5' },
      url: new URL(`http://x/api/user-workflows/5${search}`),
      locals: { user: { id: MODERATOR }, grants: { 'user.generations.view': true } },
    } as never)) as Response;
    return { status: res.status, body: (await res.json()) as { items: GeneratedWorkflow[] } };
  };

  it.each([[''], ['?ids=5-20260818171734275']])(
    'reads %s as the signed-in moderator, never with the app credential',
    async (search) => {
      expect((await call(search)).status).toBe(200);
      const reads = fetchMock.mock.calls.filter(([url]) =>
        String(url).startsWith(`${ORCHESTRATOR}/v1/manager/`)
      );
      expect(reads.length).toBeGreaterThan(0);
      for (const [, init] of reads)
        expect(new Headers(init?.headers).get('Authorization')).toBe(
          `Bearer ${orchestratorJwt(MODERATOR)}`
        );
    }
  );

  it('answers a moderator with no orchestrator sign-in with a 401 the panel can tell apart', async () => {
    // Another moderator than the one signed in above, whose exchanged token the process still holds.
    const res = (await GET({
      params: { userId: '5' },
      url: new URL('http://x/api/user-workflows/5?ids=5-20260818171734275'),
      locals: { user: { id: 2 }, grants: { 'user.generations.view': true } },
    } as never)) as Response;
    expect(res.status).toBe(401);
    const { isOrchestratorSignInRequired } = await import('$lib/orchestrator-sign-in');
    expect(isOrchestratorSignInRequired({ body: await res.json() })).toBe(true);
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith(ORCHESTRATOR))).toBe(false);
  });

  it('names the resources of the page it returns', async () => {
    const { status, body } = await call();
    expect(status).toBe(200);
    expect(body.items[0].resources[0].model).toMatchObject({
      name: 'Base Model',
      versionName: 'v1.0',
    });
  });

  it('names the resources of the listed workflows', async () => {
    const { status, body } = await call('?ids=5-20260818171734275');
    expect(status).toBe(200);
    expect(body.items[0].resources[0].model).toMatchObject({
      name: 'Base Model',
      versionName: 'v1.0',
    });
  });

  it('links each workflow to its request view only for a moderator who can open that page', async () => {
    expect((await call()).body.items[0].requestUrl).toBe('/generation/5-20260818171734275');
    deniedPages.add('/generation');
    expect((await call()).body.items[0].requestUrl).toBeNull();
    expect((await call('?ids=5-20260818171734275')).body.items[0].requestUrl).toBeNull();
  });

  it('still returns the page, resources listed by id, when the name lookup fails', async () => {
    await db.exec('DROP TABLE "ModelVersion"');
    const { status, body } = await call();
    expect(status).toBe(200);
    expect(body.items[0].resources).toEqual([ref({ versionId: 101 })]);
  });
});
