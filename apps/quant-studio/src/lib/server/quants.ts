import {
  isQuantBaseAllowed,
  QUANT_LICENSE_REFUSAL,
  QUANT_MODEL_REFUSAL,
} from '@civitai/shared/quant-license';
import { error } from '@sveltejs/kit';
import { isFormat, toQuantSource, type QuantSource, type VersionResponse } from '$lib/quant-core';
import type { SourceAnswer } from '$lib/backend';
import type { ModelQuantizationFormat } from '@civitai/orchestration-client';
import { logToAxiom, safeError } from './axiom';
import { mayDownload, mayQuantize, readVersion } from './main-app-api';

export function parseVersionId(value: unknown): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) error(400, 'A model version id is required.');
  return id;
}

export function parseFormat(value: unknown): ModelQuantizationFormat {
  if (!isFormat(value)) error(400, 'Unknown quant format.');
  return value;
}

/**
 * The version as a quant source for this user, read fresh from the main app every time: what the
 * browser sends is only an id.
 */
export async function resolveSource(
  token: string,
  locals: App.Locals,
  modelVersionId: number
): Promise<SourceAnswer> {
  try {
    const version = await readVersion(token, modelVersionId);
    if (!version) return { ok: false, reason: 'not-found' };
    const parsed = toQuantSource(version);
    if (!parsed.ok) return parsed;
    // Before the Quantize check, which refuses these too but can't say why.
    if (!isQuantBaseAllowed(parsed.source.baseModel)) return { ok: false, reason: 'no-license' };
    // The dev-login stub is not the user the pinned token belongs to, so it can't be asked about.
    if (!locals.devPreview && !(await mayQuantize(token, locals.user.id, modelVersionId))) {
      const downloadable = await mayDownload(token, locals.user.id, modelVersionId);
      return { ok: false, reason: downloadable ? 'not-available' : 'not-allowed' };
    }
    return { ok: true, source: parsed.source };
  } catch (err) {
    void logToAxiom({
      name: 'quant-source',
      type: 'error',
      userId: locals.user.id,
      modelVersionId,
      ...safeError(err),
    });
    // Nothing has been submitted yet, so a 4xx: the main app treats 5xx as a paid submit that may have started.
    error(424, 'Could not read this model right now. Try again in a minute.');
  }
}

/**
 * The version if the user may still have its files, or null: it is visible to them and the main app grants
 * `Download`. Not whether it is still quantizable, so a creator swapping the primary file does not
 * take paid quants away.
 */
export async function versionStillHeld(
  token: string,
  locals: App.Locals,
  modelVersionId: number
): Promise<VersionResponse | null> {
  try {
    const version = await readVersion(token, modelVersionId);
    if (!version) return null;
    const allowed = locals.devPreview || (await mayDownload(token, locals.user.id, modelVersionId));
    return allowed ? version : null;
  } catch (err) {
    void logToAxiom({
      name: 'quant-source',
      type: 'error',
      userId: locals.user.id,
      modelVersionId,
      ...safeError(err),
    });
    error(502, 'Could not read this model right now. Try again in a minute.');
  }
}

/** The source, or the request fails with the refusal's message. */
export async function requireSource(
  token: string,
  locals: App.Locals,
  modelVersionId: number
): Promise<QuantSource> {
  const answer = await resolveSource(token, locals, modelVersionId);
  if (!answer.ok) error(answer.reason === 'not-found' ? 404 : 403, REFUSAL_MESSAGE[answer.reason]);
  return answer.source;
}

export const REFUSAL_MESSAGE = {
  'not-found': "This model version doesn't exist or isn't available to you.",
  'not-quantizable':
    'Quant Studio takes full-precision (fp32, fp16 or bf16) safetensors checkpoints. LoRAs, GGUF files and files that are already quantized are not supported.',
  'not-allowed': "You can't download this model, so you can't make a quant of it.",
  'no-license': QUANT_LICENSE_REFUSAL,
  'not-available': QUANT_MODEL_REFUSAL,
} as const;
