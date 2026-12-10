import { describe, expect, it } from 'vitest';
import { vi } from 'vitest';
import { TRPCError } from '@trpc/server';

/**
 * StrictAirMap.getOrThrow fault classification.
 *
 * A missing AIR means the submitted generation form references a resource that
 * did NOT enrich (deleted/unavailable resource, or a form↔enrichment mismatch) —
 * a CLIENT/DATA fault. It must throw a BAD_REQUEST TRPCError (so
 * `classifyErrorFault` treats it as a client fault → HTTP 400 + info-level log),
 * NOT a plain `Error` that tRPC wraps into a generic INTERNAL_SERVER_ERROR (500).
 * This was ~10% of the orchestrator.whatIfFromGraph / generateFromGraph 500s.
 *
 * The mock preamble mirrors the sibling
 * `orchestration-new.getGenerationStatus.sysredis-soft.test.ts`: it keeps the heavy
 * DB / redis / generation.service module graph inert so the module imports cleanly
 * (StrictAirMap only depends on the real `throwBadRequestError`).
 */

vi.mock('~/server/redis/client', () => {
  const make = (): any => new Proxy(() => 'k', { get: () => make() });
  const keyProxy = make();
  return {
    redis: { packed: { get: vi.fn(), set: vi.fn() }, get: vi.fn(), set: vi.fn() },
    sysRedis: { hGet: vi.fn() },
    REDIS_KEYS: keyProxy,
    REDIS_SYS_KEYS: keyProxy,
    REDIS_SUB_KEYS: keyProxy,
    withSysReadDeadline: vi.fn((p: Promise<unknown>) => p),
  };
});
vi.mock('~/server/redis/fail-open-log', () => ({ logSysRedisFailOpen: vi.fn() }));
vi.mock('~/server/db/pgDb', () => ({ pgDbReadLong: {}, pgDbRead: {}, pgDbWrite: {} }));
vi.mock('~/server/db/db-lag-helpers', () => ({
  getDbWithoutLag: vi.fn(),
  getDbWithoutLagBatch: vi.fn(),
  preventReplicationLag: vi.fn(),
}));
vi.mock('~/server/db/datapacketDb', () => ({ datapacketDbRead: {}, datapacketDbWrite: {} }));
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: {} }));
vi.mock('~/server/search-index', () => ({}));
vi.mock('@civitai/db', () => ({
  createLagTracker: vi.fn(() => ({})),
  loadDbEnv: vi.fn(() => ({})),
}));
vi.mock('~/server/services/generation/generation.service', () => ({
  resolveTestingAccess: vi.fn(async () => false),
  getGateRules: vi.fn(async () => []),
  getSelfHostedDisabledEcosystems: vi.fn(() => [] as string[]),
  getResourceData: vi.fn(async () => []),
}));
vi.mock('~/server/services/image.service', () => ({
  getAllImages: vi.fn(),
  enqueueImageIngestion: vi.fn(),
  imagesForModelVersionsCache: {},
}));

import {
  asRunResource,
  assertPinnedFilesSent,
  refuseUnhonouredFilePicks,
  StrictAirMap,
} from '~/server/services/orchestrator/orchestration-new.service';
import type { GenerationResource } from '~/shared/types/generation.types';
import { dbMock } from '~/__tests__/mocks/db.mock';

describe('StrictAirMap.getOrThrow', () => {
  it('returns the AIR for a present resource id', () => {
    const map = new StrictAirMap([[123, 'urn:air:sdxl:model:civitai:123@456']]);
    expect(map.getOrThrow(123)).toBe('urn:air:sdxl:model:civitai:123@456');
  });

  it('throws a BAD_REQUEST TRPCError (client fault) for a missing resource id — NOT a plain Error / 500', () => {
    const map = new StrictAirMap();

    const err = (() => {
      try {
        map.getOrThrow(3005242);
        return undefined;
      } catch (e) {
        return e;
      }
    })();

    expect(err).toBeInstanceOf(TRPCError);
    expect(err).not.toBeInstanceOf(TypeError);
    expect((err as TRPCError).code).toBe('BAD_REQUEST');
    // Message preserved verbatim so moderators still see which resource + the cause.
    expect((err as TRPCError).message).toBe(
      'AIR not found for resource ID 3005242. ' +
        'This indicates a mismatch between form data and enriched resources.'
    );
  });
});

// A picked file the handler dropped would generate with the default while the user was quoted for
// the pick (docs/features/paid-model-loading.md, "The user's pick").
describe('assertPinnedFilesSent', () => {
  const pinned = 'urn:air:krea2:diffusionmodel:civitai:2735032@3373630+3262057';
  const airs = new StrictAirMap([[3373630, pinned]]);

  it('refuses steps that do not carry a pinned AIR', () => {
    const steps = [{ $type: 'imageGen', input: { model: 'turbo' } }];
    expect(() => assertPinnedFilesSent(steps, airs)).toThrow(TRPCError);
  });

  it('accepts steps that carry it', () => {
    const steps = [{ $type: 'imageGen', input: { diffusionModel: pinned } }];
    expect(() => assertPinnedFilesSent(steps, airs)).not.toThrow();
  });

  it('does not take a different file of the version for the pinned one', () => {
    const steps = [{ $type: 'imageGen', input: { diffusionModel: `${pinned}9` } }];
    expect(() => assertPinnedFilesSent(steps, airs)).toThrow(TRPCError);
  });

  it('checks nothing when no AIR is pinned', () => {
    const unpinned = new StrictAirMap([
      [3373630, 'urn:air:krea2:diffusionmodel:civitai:2735032@3373630'],
    ]);
    expect(() => assertPinnedFilesSent([{ input: { model: 'turbo' } }], unpinned)).not.toThrow();
  });
});

describe('refuseUnhonouredFilePicks', () => {
  it('refuses a request whose picked file the server could not honour', () => {
    expect(() => refuseUnhonouredFilePicks([{}, { fileRefused: true }])).toThrow(TRPCError);
  });

  it('lets a request through when every pick was honoured or none was made', () => {
    expect(() => refuseUnhonouredFilePicks([{}, { fileRefused: undefined }])).not.toThrow();
  });
});

describe('asRunResource', () => {
  const choice = (id: number, label: string, isDefault = false) => ({
    id,
    label,
    name: `model_${label}.safetensors`,
    sizeKB: 1,
    isDefault,
  });
  const enriched = {
    id: 3373630,
    name: 'V4',
    model: { id: 2735032, name: 'PornMaster', type: 'Checkpoint' },
    fileChoices: [choice(1, 'bf16', true), choice(3, 'int8')],
  } as unknown as GenerationResource;

  it('names the file each run stored, so two runs of one version read apart', () => {
    expect(asRunResource(enriched, 1, 1).file?.label).toBe('bf16');
    expect(asRunResource(enriched, 1, 3).file?.label).toBe('int8');
  });

  it('names no file for a run that stored none, or one the version no longer offers', () => {
    expect(asRunResource(enriched, 1, undefined).file).toBeUndefined();
    expect(asRunResource(enriched, 1, 99).file).toBeUndefined();
  });

  it('does not ship the other choices of the version with every run', () => {
    expect(asRunResource(enriched, 1, 3)).not.toHaveProperty('fileChoices');
  });
});
