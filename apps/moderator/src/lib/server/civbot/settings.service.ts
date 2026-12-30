import { sql } from 'kysely';
import {
  CIVBOT_CAPABILITIES,
  CIVBOT_SETTINGS_KEY,
  CIVBOT_UNAVAILABLE_AUDIENCES,
  parseCivBotSettings,
  serializeCivBotSettings,
  type CivBotAudience,
  type CivBotCapability,
  type CivBotSettings,
} from '@civitai/shared/civbot';
import { dbWrite } from '../db';
import { recordModActivity } from '../mod-activity';
import {
  configAuditActivity,
  getLastConfigChange,
  type ConfigChange,
  type SaveOutcome,
} from '../config-audit';

const settingsAudit = { type: 'CivBotSettings', id: 1, activity: 'civbot.settings.update' };

export const CIVBOT_SETTINGS_CONFLICT =
  'The settings changed while saving. Reload the page and try again.';

/** `civbot` is the brake; the rest are the capabilities. */
export type CivBotSwitch = 'civbot' | CivBotCapability;
export const CIVBOT_SWITCHES: readonly CivBotSwitch[] = ['civbot', ...CIVBOT_CAPABILITIES];

export type CivBotSettingsChange = ConfigChange<CivBotSettings>;

// The primary: the page reloads right after a save, and a replica would show the value just replaced.
async function readStored(): Promise<unknown> {
  const row = await dbWrite
    .selectFrom('KeyValue')
    .select('value')
    .where('key', '=', CIVBOT_SETTINGS_KEY)
    .executeTakeFirst();
  return row ? (row.value as unknown) : null;
}

export const getCivBotSettings = async (): Promise<CivBotSettings> =>
  parseCivBotSettings(await readStored());

/**
 * Writes `next` only while the row still holds `before` (null: there is no row yet). False when another
 * save got there first, so nothing was written. Keys in `before` this version doesn't know are kept.
 */
export async function compareAndSetCivBotSettings(
  before: unknown,
  next: CivBotSettings
): Promise<boolean> {
  const value = JSON.stringify(serializeCivBotSettings(next, before));
  if (before === null) {
    const inserted = await dbWrite
      .insertInto('KeyValue')
      .values({ key: CIVBOT_SETTINGS_KEY, value: sql`${value}::jsonb` })
      .onConflict((oc) => oc.column('key').doNothing())
      .executeTakeFirst();
    return Number(inserted.numInsertedOrUpdatedRows ?? 0) > 0;
  }
  const updated = await dbWrite
    .updateTable('KeyValue')
    .set({ value: sql`${value}::jsonb` })
    .where('key', '=', CIVBOT_SETTINGS_KEY)
    .where(sql<boolean>`value = ${JSON.stringify(before)}::jsonb`)
    .executeTakeFirst();
  return Number(updated.numUpdatedRows) > 0;
}

/** Saves `change` of the stored settings, carrying every other stored key over. Audited; a no-op writes nothing. */
async function saveCivBotSettings(
  change: (current: CivBotSettings) => CivBotSettings,
  moderatorId: number
): Promise<SaveOutcome> {
  const before = await readStored();
  const current = parseCivBotSettings(before);
  const next = change(current);
  const unchanged = JSON.stringify(next) === JSON.stringify(current);
  if (before !== null && unchanged) return { ok: true, changed: false };

  if (!(await compareAndSetCivBotSettings(before, next)))
    return { ok: false, error: CIVBOT_SETTINGS_CONFLICT };

  // The stored shapes, so `parseCivBotSettings` reads the audit the way it reads the row.
  await recordModActivity({
    userId: moderatorId,
    entityType: settingsAudit.type,
    entityId: settingsAudit.id,
    activity: configAuditActivity(settingsAudit, before, serializeCivBotSettings(next, before)),
  });
  return { ok: true, changed: true };
}

export const saveCivBotSwitch = (key: CivBotSwitch, on: boolean, moderatorId: number) =>
  saveCivBotSettings(
    (current) =>
      key === 'civbot'
        ? { ...current, enabled: on }
        : { ...current, capabilities: { ...current.capabilities, [key]: on } },
    moderatorId
  );

export async function saveCivBotAudience(
  audience: CivBotAudience,
  moderatorId: number
): Promise<SaveOutcome> {
  const unavailable = CIVBOT_UNAVAILABLE_AUDIENCES[audience];
  if (unavailable)
    return { ok: false, error: `That audience is not available yet. ${unavailable}` };
  return saveCivBotSettings((current) => ({ ...current, audience }), moderatorId);
}

export const getLastCivBotSettingsChange = (): Promise<CivBotSettingsChange | null> =>
  getLastConfigChange(settingsAudit, parseCivBotSettings);
