import { fail } from '@sveltejs/kit';
import { z } from 'zod';
import { CIVBOT_AUDIENCES } from '@civitai/shared/civbot';
import type { Actions, PageServerLoad } from './$types';
import { requireAccess, requiresGrant } from '$lib/server/access';
import { parseForm } from '$lib/server/query';
import {
  CIVBOT_SETTINGS_CONFLICT,
  CIVBOT_SWITCHES,
  getCivBotSettings,
  getLastCivBotSettingsChange,
  saveCivBotAudience,
  saveCivBotSwitch,
  type CivBotSwitch,
} from '$lib/server/civbot/settings.service';

const switchForm = z.object({
  key: z.enum(CIVBOT_SWITCHES as [CivBotSwitch, ...CivBotSwitch[]], {
    message: 'Unknown switch.',
  }),
  on: z.enum(['on', 'off'], { message: 'A switch is on or off.' }),
});

const audienceForm = z.object({
  audience: z.enum(CIVBOT_AUDIENCES, { message: 'Unknown audience.' }),
});

export const load: PageServerLoad = async ({ url, locals }) => {
  requireAccess(locals.user, url.pathname);
  const [settings, lastChange] = await Promise.all([
    getCivBotSettings(),
    getLastCivBotSettingsChange(),
  ]);
  return { settings, lastChange };
};

export const actions: Actions = {
  toggle: requiresGrant('civbot.capabilities.edit', async ({ request, locals, url }) => {
    requireAccess(locals.user, url.pathname);
    const input = parseForm(switchForm, await request.formData());
    if (typeof input === 'string') return fail(400, { error: input });
    try {
      const result = await saveCivBotSwitch(input.key, input.on === 'on', locals.user.id);
      return result.ok
        ? { success: true, changed: result.changed }
        : fail(409, { error: result.error });
    } catch (error) {
      console.error('civbot settings: could not save', { error });
      return fail(500, { error: 'The switch could not be saved. Nothing was changed; try again.' });
    }
  }),
  audience: requiresGrant('civbot.capabilities.edit', async ({ request, locals, url }) => {
    requireAccess(locals.user, url.pathname);
    const input = parseForm(audienceForm, await request.formData());
    if (typeof input === 'string') return fail(400, { error: input });
    try {
      const result = await saveCivBotAudience(input.audience, locals.user.id);
      if (result.ok) return { success: true, changed: result.changed };
      return fail(result.error === CIVBOT_SETTINGS_CONFLICT ? 409 : 400, { error: result.error });
    } catch (error) {
      console.error('civbot settings: could not save the audience', { error });
      return fail(500, {
        error: 'The audience could not be saved. Nothing was changed; try again.',
      });
    }
  }),
};
