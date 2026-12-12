import { fail } from '@sveltejs/kit';
import { z } from 'zod';
import type { Actions, PageServerLoad } from './$types';
import { canAccess, requiresGrant } from '$lib/server/access';
import {
  parseForm,
  parseIdList,
  parseIdListStrict,
  parseQuery,
  checkboxField,
} from '$lib/server/query';
import {
  BAN_REASON_CODES,
  alreadyBannedError,
  banConfirmed,
  setBanned,
} from '$lib/server/user-actions.service';
import { addUserNote } from '$lib/server/moderation-memory.service';
import {
  getAccountsOnDomains,
  getBannableIdsOnDomains,
  validateDomainSearch,
  getAccountsOnIps,
  getBanCandidates,
  getEmailDomains,
  getRegistrationIps,
  getTippersTo,
  resolveUsernamesToIds,
} from '$lib/server/bulk-ban.service';
import type { IpAccounts } from '$lib/server/bulk-ban.service';
import { insertModActivity } from '$lib/server/mod-activity';
import { EMAIL_DOMAIN_LOOKUP_ACTIVITY } from '$lib/mod-activity';

// The pasted list is in the URL so a moderator can hand a colleague the exact set they are about to
// ban, and so the preflight survives a reload.
const querySchema = z.object({
  ids: z.string().trim().catch(''),
  names: z.string().trim().catch(''),
  ips: z.string().trim().catch(''),
  // Marking already-banned accounts instead of hiding them means the list never drains, so this is
  // the only way past the 500 cap. See `getAccountsOnIps`.
  ipOffset: z.coerce.number().int().min(0).catch(0),
  // Pre-fills the domain panel only. The search itself is the `domainAccounts` action: it writes an
  // audit row, and a GET would write one on every link preload.
  domains: z.string().trim().catch(''),
  // Retool's GetUsers, parameterised. `minAccountId` defaults to its hardcoded 5400000 so the finder
  // opens on "recently created accounts" rather than on every supporter a creator has ever had.
  tippedTo: z.string().trim().catch(''),
  minTip: z.coerce.number().int().min(0).catch(50),
  minAccountId: z.coerce.number().int().min(0).catch(5_400_000),
  tipDays: z.coerce.number().int().min(0).catch(0),
});

const splitList = (value: string) =>
  value
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

export const load: PageServerLoad = async ({ url, locals }) => {
  const {
    ids,
    names,
    ips,
    ipOffset,
    domains: domainTerms,
    tippedTo,
    minTip,
    minAccountId,
    tipDays,
  } = parseQuery(url, querySchema);

  // Mass banning is the highest-blast-radius action in the app; Retool restricted this app to some
  // mods and the walkthrough treats widening it as a decision, not a default.
  const canAct = !!locals.grants['bulk-ban.execute'];

  const fromNames = names ? await resolveUsernamesToIds(splitList(names)) : [];
  const userIds = [...new Set([...parseIdList(ids.replace(/[\s\n]+/g, ',')), ...fromNames])];

  // Three of these five read ClickHouse, and a `Promise.all` made the whole page 500 when it was
  // unreachable — including the pure-Postgres halves that are the actual ban path. Losing the IP
  // clustering is a degraded investigation; losing the candidate list and the ban button on a page
  // whose job is stopping a ring is an outage. Each ClickHouse source now fails to empty and says so.
  // Not only ClickHouse: `getAccountsOnIps` hydrates ban state from Postgres after its two ClickHouse
  // queries, so either half failing lands here. The banner names the source rather than the store.
  const sourcesDown: string[] = [];
  const NO_IP_ACCOUNTS: IpAccounts = { accounts: [], total: 0, offset: 0, limit: 500 };
  const degrade = <T>(label: string, p: Promise<T>, fallback: T) =>
    p.catch((e) => {
      console.error(`[bulk-ban] ${label} unavailable`, e);
      sourcesDown.push(label);
      return fallback;
    });

  const [candidates, registrationIps, domains, ipAccounts, tippers] = await Promise.all([
    getBanCandidates(userIds),
    degrade('registration IPs', getRegistrationIps(userIds), []),
    getEmailDomains(userIds),
    ips
      ? degrade(
          'accounts on IPs',
          getAccountsOnIps(splitList(ips), { offset: ipOffset }),
          NO_IP_ACCOUNTS
        )
      : Promise.resolve(NO_IP_ACCOUNTS),
    tippedTo
      ? degrade(
          'tippers',
          getTippersTo(parseIdList(tippedTo.replace(/[\s\n]+/g, ',')), {
            minAmount: minTip,
            minAccountId,
            days: tipDays,
          }),
          []
        )
      : Promise.resolve([]),
  ]);

  return {
    ids,
    names,
    ips,
    ipOffset,
    domainTerms,
    tippedTo,
    minTip,
    minAccountId,
    tipDays,
    tippers,
    canAct,
    candidates,
    registrationIps,
    domains,
    ipAccounts,
    sourcesDown,
    // Ids that matched no account at all — a typo in a pasted list is otherwise invisible.
    unmatched: userIds.filter((id) => !candidates.some((c) => c.id === id)),
    wide: true,
  };
};

const actionFail = (message: string) => fail(400, { error: message });
const domainFail = (status: number, message: string) => fail(status, { domainError: message });

const domainSearchSchema = z.object({
  domains: z.string().max(2000),
  localPart: z.string().max(200).optional(),
  usernamePrefix: z.string().max(200).optional(),
  hideBanned: checkboxField,
  before: z.coerce.number().int().positive().optional(),
  // `all` is "Select all matching": ids only, bannable only, up to one `banAll` run.
  mode: z.enum(['page', 'all']).default('page'),
});

/**
 * NOT a concurrency bound, though it paces the loop. `toggleBan` writes `bannedAt` first and runs its
 * fan-out (model unpublish, media block, comment flagging, search-index removal, subscription cancels)
 * afterwards, so `banConfirmed` returns while all of it is still in flight. Bounding that overlap needs
 * the endpoint to report completion, which it does not.
 */
const CONFIRM_EVERY = 25;

export const actions: Actions = {
  /**
   * Retool's `BanUsers`: sequential, retrying the SAME id on failure, aborting the whole run after 5
   * consecutive failures. The cap is the safety property — without it a bad token or a downed endpoint
   * retries every account in the list rather than stopping after the first few.
   *
   * "Sequential" is weaker than it looks, which is why the checkpoint below exists. `/api/mod/ban-user`
   * answers 200 before doing any of the work, so awaiting it acknowledges a REQUEST rather than a ban,
   * and a wedged endpoint reports every account banned. Confirming every id would take the run to ~8
   * minutes; confirming every `CONFIRM_EVERY`th catches that within one checkpoint.
   */
  banAll: requiresGrant('bulk-ban.execute', async ({ request, locals }) => {
    const input = parseForm(
      z.object({
        userIds: z.string(),
        reasonCode: z.enum(BAN_REASON_CODES),
        detailsInternal: z.string().trim().max(500).optional(),
        note: z.string().trim().max(1000).optional(),
        removeMedia: checkboxField,
        removeComments: checkboxField,
      }),
      await request.formData()
    );
    if (typeof input === 'string') return actionFail(input);

    const userIds = parseIdListStrict(input.userIds, 1000);
    if (typeof userIds === 'string') return actionFail(userIds);
    if (!userIds.length) return actionFail('No accounts to ban.');

    const banned: number[] = [];
    const failed: number[] = [];
    let consecutiveFailures = 0;
    let sinceCheckpoint = 0;

    for (const userId of userIds) {
      let ok = false;
      // Retool retried the same id; one retry is enough to clear a transient blip without turning a
      // systemic failure into a long loop.
      for (let attempt = 0; attempt < 2 && !ok; attempt++) {
        const result = await setBanned({
          userId,
          ban: true,
          reasonCode: input.reasonCode,
          detailsInternal: input.detailsInternal,
          removeMedia: input.removeMedia,
          removeComments: input.removeComments,
          moderatorId: locals.user.id,
        });
        // On a RETRY, "already banned" means the first attempt landed and its response was lost — the
        // endpoint writes `bannedAt` before anything else, and `callMainApp` cannot tell a dropped
        // response from a request that never arrived. Counting that as a failure printed accounts that
        // are banned under "could not be banned", and five in a row aborted the run.
        ok = result.ok || (attempt > 0 && result.error === alreadyBannedError(true));
      }

      if (ok) {
        banned.push(userId);
        consecutiveFailures = 0;
        if (input.note && locals.user.username) {
          await addUserNote({ userId, notes: input.note, author: locals.user.username });
        }

        if (++sinceCheckpoint >= CONFIRM_EVERY) {
          sinceCheckpoint = 0;
          if (!(await banConfirmed(userId)))
            return fail(502, {
              error:
                `${banned.length} accounts were accepted, but the most recent has not taken effect — ` +
                'the ban endpoint may be failing silently. The rest were not attempted; reload and ' +
                'check before re-running.',
              banned: banned.length,
            });
        }
      } else {
        failed.push(userId);
        consecutiveFailures++;
        // Retool's cap. Stop rather than work through the rest of the list against a broken endpoint.
        if (consecutiveFailures >= 5) {
          return fail(400, {
            error: `Stopped after 5 consecutive failures. ${banned.length} banned, ${failed.length} failed; the rest were not attempted.`,
            banned: banned.length,
          });
        }
      }
    }

    return {
      success: true,
      banned: banned.length,
      warning: failed.length
        ? `${failed.length} could not be banned: ${failed.slice(0, 20).join(', ')}`
        : undefined,
    };
  }),

  /**
   * The email-domain census. An action, not part of `load`: paging must not re-run the five other
   * sources, a failure here must leave the page and the ban button standing, and the audit row is a
   * write that a link preload would otherwise make.
   *
   * 🔴 FAILS CLOSED ON THE AUDIT ROW. Accounts and their emails are returned only after the row naming
   * who searched what has been written; a lookup that cannot be recorded shows nothing.
   */
  domainAccounts: async ({ request, locals }) => {
    // The hook already gates this path; checked here too so the refusal does not depend on the hook.
    if (!canAccess(locals.user, '/retool/bulk-ban')) return domainFail(403, 'Not permitted.');

    const input = parseForm(domainSearchSchema, await request.formData());
    if (typeof input === 'string') return domainFail(400, input);
    const search = validateDomainSearch({
      domains: splitList(input.domains),
      includeBanned: !input.hideBanned,
      localPart: input.localPart,
      usernamePrefix: input.usernamePrefix,
      before: input.before ?? null,
    });
    if ('refused' in search) return domainFail(400, search.refused);

    const lookup = {
      userId: locals.user.id,
      // Not a real entity type, and no id: the row cannot read as an action on an account.
      entityType: 'emailDomain',
      entityId: null,
      activity: EMAIL_DOMAIN_LOOKUP_ACTIVITY,
    };
    const searched = {
      domains: search.domains,
      localPart: search.localPart ?? null,
      usernamePrefix: search.usernamePrefix ?? null,
      includeBanned: search.includeBanned,
      before: search.before ?? null,
      mode: input.mode,
    };

    let result: Awaited<ReturnType<typeof getAccountsOnDomains | typeof getBannableIdsOnDomains>>;
    try {
      result =
        input.mode === 'all'
          ? await getBannableIdsOnDomains(search)
          : await getAccountsOnDomains(search);
    } catch (e) {
      console.error('[bulk-ban] email-domain search unavailable', e);
      // Nothing is returned, so the attempt is recorded best-effort rather than gating anything. Not
      // `recordModActivity`: its failure log carries the whole input, and these terms stay out of logs.
      await insertModActivity({
        ...lookup,
        details: { ...searched, resultCount: 0, failed: true },
      }).catch((auditError) =>
        console.error(
          `[bulk-ban] ${EMAIL_DOMAIN_LOOKUP_ACTIVITY} audit row not written`,
          auditError
        )
      );
      return domainFail(
        503,
        'The domain search is unavailable right now. The rest of Bulk Ban still works.'
      );
    }

    const timedOut = 'refused' in result;
    let resultCount = 0;
    if ('ids' in result) resultCount = result.ids.length;
    else if ('accounts' in result) resultCount = result.total ?? result.accounts.length;
    try {
      await insertModActivity({
        ...lookup,
        details: { ...searched, resultCount, ...(timedOut ? { timedOut: true } : {}) },
      });
    } catch (e) {
      console.error('[bulk-ban] email-domain lookup audit row not written', e);
      return domainFail(
        503,
        'This lookup could not be recorded, so no results are shown. Try again.'
      );
    }

    if ('refused' in result) return domainFail(400, result.refused);
    return 'ids' in result ? { domainIds: result } : { domainPage: result };
  },

  /**
   * Retool's `button2` ("Add Notes"), which triggered `UserNotes` ALONE — it did not ban. Two things
   * were lost by only writing notes inside the ban loop: annotating a cohort you have identified but
   * not yet decided on, and noting the accounts a ban failed on or that were already banned.
   *
   * Not senior-gated: a note is not an enforcement action, and the page's own `/users` gate already
   * applies. Notes go on EVERY matched candidate, banned or not — that is the point.
   */
  addNotes: async ({ request, locals }) => {
    if (!canAccess(locals.user, '/users')) return actionFail('Not permitted.');
    const author = locals.user.username;
    if (!author) return actionFail('Your account has no username to attribute the note to.');

    const input = parseForm(
      z.object({
        userIds: z.string(),
        note: z.string().trim().min(1).max(1000),
      }),
      await request.formData()
    );
    if (typeof input === 'string') return actionFail(input);

    const userIds = parseIdListStrict(input.userIds, 5000);
    if (typeof userIds === 'string') return actionFail(userIds);
    if (!userIds.length) return actionFail('No accounts to annotate.');

    const results = await Promise.all(
      userIds.map((userId) =>
        addUserNote({ userId, notes: input.note, author })
          .then(() => true)
          .catch(() => false)
      )
    );
    const noted = results.filter(Boolean).length;
    if (noted === 0) return actionFail('Could not write any notes.');

    return {
      success: true,
      noted,
      warning:
        noted < userIds.length
          ? `${userIds.length - noted} note(s) could not be written.`
          : undefined,
    };
  },
};
