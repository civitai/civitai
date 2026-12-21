import { describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';
// Type-only namespace import so the `importOriginal` generic below keeps FULL
// module typing (the mock calls through to `actual.isWorkflowAvailableFor`) without
// an inline `import()` type annotation, which `consistent-type-imports` forbids.
import type * as WorkflowAvailability from '~/shared/generation/config/workflow-availability';

/**
 * The base-model-level half of the edit-only guard in
 * `resolveBlockImageWorkflowType`: a base model that supports `img2img:edit`
 * but NOT `txt2img` cannot honour a body with no `sourceImage`.
 *
 * The real config has no edit-only image base model, so this file mocks only
 * `isWorkflowAvailableFor` (the single function the guard consults) to stand
 * one up.
 *
 * It lives in its own file because the mock is module-scoped and the rest of
 * the workflow.service suite deliberately runs against the REAL workflow config.
 */

const { availability } = vi.hoisted(() => ({
  // workflowId|baseModel -> available
  availability: { map: new Map<string, boolean>() },
}));

vi.mock('~/shared/generation/config/workflow-availability', async (importOriginal) => {
  const actual = await importOriginal<typeof WorkflowAvailability>();
  return {
    ...actual,
    isWorkflowAvailableFor: (workflowId: string, baseModel: string) => {
      const override = availability.map.get(`${workflowId}|${baseModel}`);
      return override ?? actual.isWorkflowAvailableFor(workflowId, baseModel);
    },
  };
});

import { allBaseModels } from '@civitai/shared/basemodel2';
import { resolveBlockImageWorkflowType } from '../workflow.service';
import { dbMock } from '~/__tests__/mocks/db.mock';

// A stand-in base model; the mock decides its capabilities.
const FAKE = 'Fake Edit-Only';

function setAvailability(entries: Record<string, boolean>) {
  availability.map.clear();
  for (const [key, value] of Object.entries(entries)) availability.map.set(key, value);
}

const bareBody = {
  kind: 'textToImage' as const,
  modelId: 7,
  modelVersionId: 99,
  params: { prompt: 'a cat', quantity: 1 },
};

describe('edit-only BASE MODEL + no sourceImage', () => {
  it('rejects a bare body on a base model that supports img2img:edit but not txt2img', () => {
    setAvailability({
      [`txt2img|${FAKE}`]: false,
      [`img2img|${FAKE}`]: false,
      [`img2img:edit|${FAKE}`]: true,
    });
    let caught: unknown;
    try {
      resolveBlockImageWorkflowType(bareBody as never, FAKE);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(TRPCError);
    expect(caught).toMatchObject({ code: 'BAD_REQUEST' });
    expect((caught as TRPCError).message).toContain('edit-only');
    expect((caught as TRPCError).message).toContain('sourceImage');
  });

  it('still returns txt2img when the base model supports BOTH', () => {
    setAvailability({
      [`txt2img|${FAKE}`]: true,
      [`img2img:edit|${FAKE}`]: true,
    });
    expect(resolveBlockImageWorkflowType(bareBody as never, FAKE)).toBe('txt2img');
  });

  it('still returns txt2img for a txt2img-only base model', () => {
    setAvailability({
      [`txt2img|${FAKE}`]: true,
      [`img2img|${FAKE}`]: false,
      [`img2img:edit|${FAKE}`]: false,
    });
    expect(resolveBlockImageWorkflowType(bareBody as never, FAKE)).toBe('txt2img');
  });

  it('still returns txt2img when no base model is given', () => {
    setAvailability({});
    expect(resolveBlockImageWorkflowType(bareBody as never, undefined)).toBe('txt2img');
  });

  // If this fails, an edit-only image base model has shipped and the mock above
  // is no longer the only way to exercise the guard.
  it('documents that no REAL base model is currently edit-only', async () => {
    setAvailability({});
    const { isWorkflowAvailableFor } = await import(
      '~/shared/generation/config/workflow-availability'
    );
    const editOnly = allBaseModels.filter(
      ({ key }) =>
        isWorkflowAvailableFor('img2img:edit', key) && !isWorkflowAvailableFor('txt2img', key)
    );
    expect(editOnly).toEqual([]);
  });
});
