import { scopedAddress } from 'form-graph';
import { ecosystemByKey, ecosystemGroups } from '~/shared/constants/basemodel.constants';

/**
 * One-time carry-over of a user's v1 generation-form state into the
 * form-graph store. Deliberately partial: only the fields worth preserving
 * (prompt/negativePrompt, outputFormat, priority, quantity, workflow,
 * per-output ecosystem, per-family model + resources) — everything else
 * starts fresh. Values are copied raw; the hub's input schemas validate them
 * on first parse, so a stale or malformed v1 value degrades to the default
 * rather than breaking the form.

 */

const V1_KEY = 'generation-graph';
const OUTPUT_TYPES = ['image', 'video', 'audio', 'model3d'] as const;

function readRecord(
  read: (key: string) => string | null,
  key: string
): Record<string, unknown> | undefined {
  const raw = read(key);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The intent record to seed the form-graph store with, or undefined if v1 holds nothing. */
export function buildV1MigrationIntent(
  read: (key: string) => string | null
): Record<string, unknown> | undefined {
  const intent: Record<string, unknown> = {};
  const take = (source: Record<string, unknown> | undefined, key: string, address = key) => {
    const value = source?.[key];
    if (value !== undefined) intent[address] = value;
  };

  const global = readRecord(read, V1_KEY);
  take(global, 'workflow');
  take(global, 'prompt');
  take(global, 'negativePrompt');
  // v1 kept one quantity for every output; it was almost always an image count
  take(global, 'quantity', scopedAddress('quantity', 'image'));

  const preferences = readRecord(read, `${V1_KEY}.preferences`);
  take(preferences, 'outputFormat');
  take(preferences, 'priority');

  for (const output of OUTPUT_TYPES) {
    const record = readRecord(read, `${V1_KEY}.output.${output}`);
    // The base model field reads an ecosystem key as its base model.
    take(record, 'ecosystem', scopedAddress('baseModel', output));
  }

  // Same bucket keys on both sides: grouped ecosystems store under the group
  // id, standalone ones under their own key, matching `familyScope`.
  const familyKeys = new Set<string>([
    ...ecosystemGroups.map((group) => group.id),
    ...ecosystemByKey.keys(),
  ]);
  for (const familyKey of familyKeys) {
    const record = readRecord(read, `${V1_KEY}.ecosystem.${familyKey}`);
    take(record, 'model', scopedAddress('model', familyKey));
    take(record, 'resources', scopedAddress('resources', familyKey));
  }

  return Object.keys(intent).length ? intent : undefined;
}

/**
 * Runs the migration against localStorage, ONCE EVER — a separate marker key
 * records that it ran, so deleting the form record later means a fresh form,
 * not a replay of years-old v1 state (which is exactly how it first surfaced:
 * clearing the record resurrected a stale v1 workflow with no ecosystem).
 */
export function migrateV1GenerationStorage(targetKey: string) {
  if (typeof localStorage === 'undefined') return;
  const markerKey = `${targetKey}:migrated`;
  try {
    if (localStorage.getItem(markerKey) !== null) return;
    localStorage.setItem(markerKey, '1');
    if (localStorage.getItem(targetKey) !== null) return;
    const intent = buildV1MigrationIntent((key) => localStorage.getItem(key));
    if (intent) localStorage.setItem(targetKey, JSON.stringify(intent));
  } catch {
    // Quota/privacy-mode failures: start fresh instead.
  }
}

/**
 * Copies each output's stored ecosystem key to its `baseModel` address, which reads it as a base
 * model. The old address stays for a rollback.
 */
export function migrateSelectionStorage(targetKey: string) {
  try {
    const record = readRecord((key) => localStorage.getItem(key), targetKey);
    if (!record) return;
    for (const output of OUTPUT_TYPES)
      record[scopedAddress('baseModel', output)] ??= record[scopedAddress('ecosystem', output)];
    localStorage.setItem(targetKey, JSON.stringify(record));
  } catch {
    // No storage, or quota/privacy mode: the selection falls back to the default.
  }
}
