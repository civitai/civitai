import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshPglite } from '../../../test/pglite';
import type { GeneratedWorkflow, WorkflowResource } from '../user-workflows.service';
import { pgliteDialect } from './abuse-detection-pglite.harness';

const { dbHandle } = vi.hoisted(() => ({ dbHandle: { current: null as unknown } }));

vi.mock('$lib/server/db', () => ({
  get dbRead() {
    if (!dbHandle.current) throw new Error('the pglite client was not installed for this test');
    return dbHandle.current;
  },
  dbWrite: {},
}));

const { nameWorkflowResources } = await import('../workflow-resources.service');

let db: PGlite;
let statements = 0;

beforeEach(async () => {
  db = await freshPglite();
  await db.exec(`
    CREATE TABLE "Model" (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE "ModelVersion" (id INTEGER PRIMARY KEY, "modelId" INTEGER NOT NULL, name TEXT NOT NULL);
    INSERT INTO "Model" (id, name) VALUES (1, 'Base Model'), (2, 'Style LoRA');
    INSERT INTO "ModelVersion" (id, "modelId", name) VALUES (101, 1, 'v1.0'), (202, 2, 'v2');
  `);
  statements = 0;
  dbHandle.current = new Kysely({
    dialect: pgliteDialect(db, { onQuery: () => (statements += 1) }),
  });
});

afterEach(async () => {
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
