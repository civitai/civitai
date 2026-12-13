/**
 * The three site contexts a semantic-search router test runs under, with the browsing-level cap the real
 * requestDomainBrowsingLevelCap gives each (the same call the procedure middleware makes): no host is held
 * to PG (1); a site without mature content caps a signed-in viewer to the SFW levels (3); a site with it
 * caps nothing. Literal: a change to the cap rule turns these red.
 */
export const SITE_VIEWER = {
  id: 77,
  onboarding: 15,
  emailVerified: new Date('2026-01-01'),
  meta: {},
};

export const SITES = {
  'no host': { req: { headers: {} }, user: undefined, canViewNsfw: true, cap: 1 },
  'no mature content': {
    req: { headers: { host: 'civitai.example' } },
    user: SITE_VIEWER,
    canViewNsfw: false,
    cap: 3,
  },
  'mature content': {
    req: { headers: { host: 'civitai.example' } },
    user: SITE_VIEWER,
    canViewNsfw: true,
    cap: undefined,
  },
} as const;
export type Site = keyof typeof SITES;
