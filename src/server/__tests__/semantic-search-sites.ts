/**
 * The three site contexts a semantic-search router test runs under, with the browsing-level cap
 * requestDomainBrowsingLevelCap gives each (literal: a change to the cap rule turns these red).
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
