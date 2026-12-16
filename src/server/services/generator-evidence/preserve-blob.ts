import { createHash, randomBytes } from 'crypto';
import { Readable, Transform } from 'stream';
import type { ReadableStream as NodeReadableStream } from 'stream/web';
import type { EvidenceRole } from '~/server/services/generator-evidence/evidence-refs';
import { EVIDENCE_MEDIA_TYPES } from '~/server/services/generator-evidence/evidence-meta';
import type { OrchestratorConfig } from '~/server/services/generator-evidence/orchestrator-evidence';
import {
  copyManagerBlob,
  describeManagerBlob,
  fetchBlobContent,
  probeBlob,
  refreshBlob,
} from '~/server/services/generator-evidence/orchestrator-evidence';

export type EvidenceStatus =
  | 'preserved'
  | 'blocked-unreadable'
  | 'gone'
  | 'unavailable'
  | 'external'
  | 'excluded';

/** One file of `details.generatedImages[].blobs[]` on a report filed with preserved evidence. */
export type StoredEvidenceBlob = {
  blobId: string;
  role: EvidenceRole;
  status: EvidenceStatus;
  stepName?: string;
  reason?: string;
  blockedReason?: string;
  /** Lifetime restarted at the orchestrator, for a file it withholds from us. */
  refreshedAt?: string;
  host?: string;
  evidenceKey?: string;
  sha256?: string;
  bytes?: number;
  contentType?: string;
  preservedAt?: string;
  preservedById?: number;
  /** A moderator kept this file out of the report; its copy, if any, is still retained. */
  excluded?: { reason: string; byId: number; at: string; status: EvidenceStatus };
  /** Earlier copies of this file a moderator replaced with a fresh one. */
  replaced?: {
    status: EvidenceStatus;
    evidenceKey?: string;
    sha256?: string;
    at: string;
    byId: number;
  }[];
  /** For an input: the outputs of the same workflow, which were made from it. */
  derivedOutputIds?: string[];
  /** For an output: the orchestrator job that produced it. */
  orchestratorJobId?: string;
  /** Only a preserve run's manifest names this file for the workflow, so it is never fetched. */
  fromManifest?: true;
};

export type EvidenceStore = {
  /** At most `limit` bytes: a longer object comes back cut at `limit + 1`, never read whole. */
  read(key: string, limit: number): Promise<Uint8Array>;
  upload(key: string, body: Readable, contentType: string): Promise<void>;
  head(key: string): Promise<{ bytes: number } | null>;
  sha256(key: string): Promise<string>;
  /** A short-lived url that takes one upload of exactly `bytes` bytes of `contentType` to `key`. */
  presignPut?(key: string, bytes: number, contentType: string): Promise<string>;
};

export type PreserveBlobDeps = {
  config: OrchestratorConfig;
  store: EvidenceStore;
  now?: () => Date;
  /** Whether a withheld blob is copied by the orchestrator itself. Absent: it is not. */
  copyWithheld?: () => Promise<boolean>;
  /**
   * Told of every copy the orchestrator was asked to make: how it ended and the key it was signed to
   * write, so a copy that landed but was not verified can still be found.
   */
  onWithheldCopy?: (copy: WithheldCopy) => void;
};

export type WithheldCopy = { blobId: string; status: EvidenceStatus; evidenceKey: string };

export const MAX_EVIDENCE_BYTES = 256 * 1024 * 1024;

export const evidenceKeyFor = (userId: number, jobKey: string, blobId: string) =>
  `generator-evidence/${userId}/${jobKey}/${blobId}`;

/**
 * Where the orchestrator puts its copy. Its request path is logged on its side, so the key carries
 * nothing about the file, the user, the job or the report.
 */
export const opaqueEvidenceKey = () => randomBytes(16).toString('hex');

function hashing(limit: number) {
  const hash = createHash('sha256');
  let bytes = 0;
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (bytes > limit) return done(new Error(`larger than ${limit} bytes`));
      hash.update(chunk);
      done(null, chunk);
    },
  });
  return { stream, result: () => ({ sha256: hash.digest('hex'), bytes }) };
}

/**
 * Copies one blob's original bytes into the evidence store, hashing them on the way, and reads the copy
 * back before calling it preserved. A withheld blob cannot be read from here. With `copyWithheld` on,
 * the orchestrator copies it to a presigned upload and the copy is read back the same way; otherwise
 * it is recorded as unreadable. Its lifetime is restarted unless it was preserved or is gone.
 */
export async function preserveBlob(
  deps: PreserveBlobDeps,
  input: {
    userId: number;
    jobKey: string;
    blobId: string;
    role: EvidenceRole;
    stepName?: string;
    blockedReason?: string;
    moderatorId: number;
  }
): Promise<StoredEvidenceBlob> {
  const now = deps.now ?? (() => new Date());
  const base = {
    blobId: input.blobId,
    role: input.role,
    ...(input.stepName && { stepName: input.stepName }),
  };
  const refreshed = async () =>
    (await refreshBlob(deps.config, input.blobId).catch(() => false))
      ? { refreshedAt: now().toISOString() }
      : {};
  const blocked = async (reason?: string): Promise<StoredEvidenceBlob> => {
    const blockedReason = reason ?? input.blockedReason ?? 'withheld';
    if (deps.copyWithheld && (await deps.copyWithheld().catch(() => false)))
      return copyWithheld(blockedReason);
    return { ...base, status: 'blocked-unreadable', blockedReason, ...(await refreshed()) };
  };

  /**
   * Preserved only when the size the orchestrator described, the size and sha256 it says it sent, and
   * the size and sha256 the store reads back all agree.
   */
  const copyWithheld = async (blockedReason: string): Promise<StoredEvidenceBlob> => {
    const unavailable = async (reason: string): Promise<StoredEvidenceBlob> => ({
      ...base,
      status: 'unavailable',
      reason,
      blockedReason,
      ...(await refreshed()),
    });
    const gone: StoredEvidenceBlob = {
      ...base,
      status: 'gone',
      reason: 'not found at the orchestrator',
      blockedReason,
    };

    const described = await describeManagerBlob(deps.config, input.blobId).catch(() => undefined);
    if (described === null) return gone;
    if (!described) return unavailable('the orchestrator did not describe the file');
    const { bytes, contentType } = described;
    if (!bytes) return unavailable('the orchestrator holds no size for the file');
    if (bytes > MAX_EVIDENCE_BYTES) return unavailable('too large to preserve');
    if (!contentType || !EVIDENCE_MEDIA_TYPES.has(contentType))
      return unavailable(`not media (${contentType || 'none'})`);
    if (!deps.store.presignPut) return unavailable('the evidence store cannot take a copy');

    const evidenceKey = opaqueEvidenceKey();
    const url = await deps.store.presignPut(evidenceKey, bytes, contentType).catch(() => null);
    if (!url) return unavailable('the evidence store did not sign the copy');
    const result = await copyAndVerify(
      evidenceKey,
      url,
      { bytes, contentType },
      blockedReason,
      gone,
      unavailable
    );
    deps.onWithheldCopy?.({ blobId: input.blobId, status: result.status, evidenceKey });
    return result;
  };

  const copyAndVerify = async (
    evidenceKey: string,
    url: string,
    { bytes, contentType }: { bytes: number; contentType: string },
    blockedReason: string,
    gone: StoredEvidenceBlob,
    unavailable: (reason: string) => Promise<StoredEvidenceBlob>
  ): Promise<StoredEvidenceBlob> => {
    const copy = await copyManagerBlob(deps.config, input.blobId, { url, bytes });
    if (!copy.ok) return copy.gone ? gone : unavailable(copy.reason);

    const head = await deps.store.head(evidenceKey).catch(() => null);
    const stored = head ? await deps.store.sha256(evidenceKey).catch(() => null) : null;
    if (!head || copy.bytes !== bytes || head.bytes !== bytes || stored !== copy.sha256)
      return unavailable('the stored copy did not read back the same');

    return {
      ...base,
      status: 'preserved',
      blockedReason: copy.blockedReason ?? blockedReason,
      evidenceKey,
      sha256: copy.sha256,
      bytes,
      // The type the upload was signed for, which the store enforces, not the one the orchestrator reports.
      contentType,
      preservedAt: now().toISOString(),
      preservedById: input.moderatorId,
    };
  };

  const probe = await probeBlob(deps.config, input.blobId).catch((e: Error) => ({
    kind: 'unavailable' as const,
    status: 0,
    reason: e.message,
  }));
  if (probe.kind === 'blocked') return blocked(probe.reason);
  if (probe.kind === 'gone')
    return { ...base, status: 'gone', reason: 'not found at the orchestrator' };
  if (probe.kind === 'unavailable') return { ...base, status: 'unavailable', reason: probe.reason };

  const content = await fetchBlobContent(deps.config, probe.url).catch((e: Error) => ({
    ok: false as const,
    reason: e.message,
    blocked: false,
  }));
  if (!content.ok) {
    if (content.blocked) return blocked();
    return { ...base, status: 'unavailable', reason: content.reason };
  }
  if (content.contentLength && content.contentLength > MAX_EVIDENCE_BYTES) {
    void content.body.cancel();
    return { ...base, status: 'unavailable', reason: 'too large to preserve' };
  }

  const evidenceKey = evidenceKeyFor(input.userId, input.jobKey, input.blobId);
  const hasher = hashing(MAX_EVIDENCE_BYTES);
  try {
    const source = Readable.fromWeb(content.body as NodeReadableStream<Uint8Array>);
    source.on('error', (e) => hasher.stream.destroy(e));
    hasher.stream.on('error', (e) => source.destroy(e));
    await deps.store.upload(evidenceKey, source.pipe(hasher.stream), content.contentType);
  } catch (e) {
    return { ...base, status: 'unavailable', reason: `copy failed: ${(e as Error).message}` };
  }
  const { sha256, bytes } = hasher.result();

  const head = await deps.store.head(evidenceKey).catch(() => null);
  const stored = head ? await deps.store.sha256(evidenceKey).catch(() => null) : null;
  if (!head || head.bytes !== bytes || stored !== sha256)
    return { ...base, status: 'unavailable', reason: 'the stored copy did not read back the same' };

  return {
    ...base,
    status: 'preserved',
    evidenceKey,
    sha256,
    bytes,
    contentType: content.contentType,
    preservedAt: now().toISOString(),
    preservedById: input.moderatorId,
  };
}
