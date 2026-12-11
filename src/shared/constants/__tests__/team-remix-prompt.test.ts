import { describe, expect, it } from 'vitest';
import { BIRTHDAY_2026_TEAMS } from '~/shared/constants/birthday2026.constants';
import { TEAM_REMIX_PROMPT, teamRemixApp } from '~/shared/constants/remix-apps.constants';
import { auditPrompt } from '~/utils/metadata/audit';
import { createProfanityFilter } from '~/libs/profanity-simple';

/** The shipped lists, as the browser and the soft-block re-audit use them. */
const SHIPPED = createProfanityFilter();

// The server's prompt gate runs no profanity list on any domain; the shipped list is still checked here so the prompt stays clean if it is reinstated.
const DOMAINS = [
  ['civitai.com', true],
  ['civitai.red', false],
] as const;

describe('team remix prompt vs the prompt audit', () => {
  it.each(
    BIRTHDAY_2026_TEAMS.flatMap((team) => DOMAINS.map(([domain, green]) => [team, domain, green]))
  )('passes for Team %s on %s', (team, _domain, green) => {
    const { prompt } = teamRemixApp(team as string);
    expect(prompt).toContain(`Team ${team}`);
    expect(auditPrompt(prompt, undefined, green ? SHIPPED : undefined)).toMatchObject({
      success: true,
    });
  });

  // Control: the same prompt with a stated age. If this passes, the audit above proves nothing.
  it('refuses the prompt once it states an age', () => {
    const aged = TEAM_REMIX_PROMPT.replace(
      'a Civitai anniversary party',
      'a Civitai 4 years anniversary party'
    ).replaceAll('{{team}}', 'Pink');
    expect(aged).toContain('Civitai 4 years anniversary party');
    expect(auditPrompt(aged).success).toBe(false);
  });
});
