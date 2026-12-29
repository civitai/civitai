import { fail } from '@sveltejs/kit';
import { db } from '$lib/server/db';
import { requireMemberRank } from '$lib/server/membership';
import { mutedFailure } from '$lib/server/standing';
import { requestStanding, requireRequestMember } from '$lib/server/request-reads';
import {
  hiddenTagGroups,
  playerPrefs,
  setTagGroupHidden,
  setYesNoQuestions,
} from '$lib/server/player-prefs';
import { isKnightsTagGroupKey, KNIGHTS_TAG_GROUPS } from '$lib/server/knights-tag-groups';
import { yesNoConfig } from '$lib/server/yesno/runtime';
import { tunesServing } from '$lib/server/ranks';
import { judgesReports } from '$lib/server/yesno/rating-report';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
  const [status, player] = await Promise.all([
    requireRequestMember(db, locals),
    db
      .selectFrom('NewOrderPlayer')
      .select('startAt')
      .where('userId', '=', locals.user.id)
      .executeTakeFirst(),
  ]);
  // Acolytes restart too, so career is returned on every path.
  const career = { swornIn: player?.startAt.toISOString() ?? null };
  if (!tunesServing(status.rank))
    return {
      questions: { available: false as const },
      tagGroups: { available: false as const },
      career,
    };
  const { playerDefault, share, tagReview } = await yesNoConfig();
  const [prefs, hidden] = await Promise.all([
    playerPrefs(db, locals.user.id, playerDefault),
    hiddenTagGroups(db, locals.user.id),
  ]);
  // With both question sources off on the Config page, only the ranks that judge content checks are still asked anything;
  // for the rest the section goes, and the stored choice stays for when questions come back.
  const contentChecks = judgesReports(status.rank);
  const questionsServed = share > 0 || tagReview || contentChecks;
  const on = prefs.yesNo || (contentChecks && !prefs.yesNoOff);
  return {
    questions: questionsServed ? { available: true as const, on } : null,
    tagGroups: {
      available: true as const,
      groups: KNIGHTS_TAG_GROUPS.map((group) => ({
        key: group.key,
        label: group.label,
        description: group.description,
        hidden: hidden.includes(group.key),
      })),
    },
    career,
  };
};

export const actions: Actions = {
  questions: async ({ locals, request }) => {
    const rank = await requireMemberRank(db, locals.user.id);
    if ((await requestStanding(db, locals)).muted) return mutedFailure();
    if (!tunesServing(rank))
      return fail(403, { message: 'Yes/no questions can be turned off from Knight.' });
    const value = (await request.formData()).get('questions');
    if (value !== 'on' && value !== 'off') return fail(400, { message: 'Choose on or off.' });
    const on = value === 'on';
    await setYesNoQuestions(db, locals.user.id, on, new Date());
    return { questions: on };
  },
  tagGroup: async ({ locals, request }) => {
    const rank = await requireMemberRank(db, locals.user.id);
    if ((await requestStanding(db, locals)).muted) return mutedFailure();
    if (!tunesServing(rank))
      return fail(403, { message: 'Content groups can be hidden from Knight.' });
    const form = await request.formData();
    const key = form.get('key');
    const value = form.get('hidden');
    if (typeof key !== 'string' || !isKnightsTagGroupKey(key))
      return fail(400, { message: 'Choose one of the groups.' });
    if (value !== 'on' && value !== 'off') return fail(400, { message: 'Choose on or off.' });
    const hidden = value === 'on';
    await setTagGroupHidden(db, locals.user.id, key, hidden, new Date());
    return { tagGroup: key, hidden };
  },
};
