import { describe, it, expect } from 'vitest';
import { resolveAuthGuard } from '../route-guard';
import { isDevDatabasePreview, isPreviewApiAllowed } from '../preview-access';

const mod = { user: { id: 5, isModerator: true } };
const regular = { user: { id: 5, isModerator: false } };
const anon = null;

const prod = { isProd: true, isPreview: false };
const preview = { isProd: false, isPreview: true };
const dev = { isProd: false, isPreview: false };

describe('resolveAuthGuard', () => {
  describe('/moderator', () => {
    it('sends an anon user to login (with returnUrl)', () => {
      expect(resolveAuthGuard('/moderator/reports', anon, prod)).toEqual({
        redirect: '/login?returnUrl=%2Fmoderator%2Freports',
      });
    });
    it('sends a logged-in non-moderator home (login would loop)', () => {
      expect(resolveAuthGuard('/moderator/reports', regular, prod)).toEqual({ redirect: '/' });
    });
    it('admits a moderator', () => {
      expect(resolveAuthGuard('/moderator/reports', mod, prod)).toBeNull();
    });
  });

  describe('/testing', () => {
    it('requires a moderator in prod', () => {
      expect(resolveAuthGuard('/testing/demo', regular, prod)).toEqual({ redirect: '/' });
      expect(resolveAuthGuard('/testing/demo', anon, prod)).toEqual({
        redirect: '/login?returnUrl=%2Ftesting%2Fdemo',
      });
    });
    it('is open to everyone outside prod', () => {
      expect(resolveAuthGuard('/testing/demo', regular, dev)).toBeNull();
      expect(resolveAuthGuard('/testing/demo', anon, dev)).toBeNull();
    });
  });

  describe('preview deploy', () => {
    it('sends an anon user to login', () => {
      expect(resolveAuthGuard('/models', anon, preview)).toEqual({
        redirect: '/login?returnUrl=%2Fmodels',
      });
    });
    it('admits a moderator without a Flipt check', () => {
      expect(resolveAuthGuard('/models', mod, preview)).toBeNull();
    });
    it('defers a logged-in non-moderator to the preview Flipt check', () => {
      expect(resolveAuthGuard('/models', regular, preview)).toEqual({ needsPreviewCheck: true });
    });
    it('never gates the login or preview-restricted pages', () => {
      expect(resolveAuthGuard('/login', anon, preview)).toBeNull();
      expect(resolveAuthGuard('/preview-restricted', anon, preview)).toBeNull();
    });
  });

  describe('normal pages', () => {
    it('allows any user (no guard match)', () => {
      expect(resolveAuthGuard('/models', regular, prod)).toBeNull();
      expect(resolveAuthGuard('/models', anon, prod)).toBeNull();
      expect(resolveAuthGuard('/', mod, prod)).toBeNull();
    });
  });
});

// Policy decided in #11436: the API shares the page gate's exemptions, and only a preview on an
// explicit non-production database is gated on the API.
describe('preview API gate (#11436)', () => {
  // The gate's own Flipt answer, so only the exemptions decide.
  const refuse = async () => false;
  const devDbPreview: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    IS_PREVIEW: 'true',
    DATABASE_ENVIRONMENT: 'non-production',
  };
  const session = regular as Parameters<typeof isPreviewApiAllowed>[1];
  const opts = (checkAccess = refuse, env: NodeJS.ProcessEnv = devDbPreview) => ({
    env,
    checkAccess,
  });

  // [path, exempt]. Pages and API share one exemption list; each answer is pinned, not derived.
  const cases: [string, boolean][] = [
    ['/login', true],
    ['/login/callback', true],
    ['/preview-restricted', true],
    ['/api/auth/session', true],
    ['/api/auth/post-login', true],
    ['/api/auth/logout', false],
    ['/api/auth/callback', false],
    ['/api/auth/session/x', false],
    ['/models', false],
    ['/preview-restricted/x', false],
    ['/api/trpc/user.getSettings', false],
    ['/api/v1/me', false],
  ];

  it.each(cases)('%s: exempt=%s for pages and API alike', async (path, exempt) => {
    expect(resolveAuthGuard(path, regular, preview)).toEqual(
      exempt ? null : { needsPreviewCheck: true }
    );
    expect(await isPreviewApiAllowed(path, session, opts())).toBe(exempt);
    // Signed out: the page gate sends to sign-in unless exempt, and the API refuses.
    expect(resolveAuthGuard(path, anon, preview) === null).toBe(exempt);
    expect(await isPreviewApiAllowed(path, anon, opts())).toBe(exempt);
  });

  it('defers a signed-in non-moderator to the access check, and admits a moderator without it', async () => {
    expect(
      await isPreviewApiAllowed(
        '/api/v1/me',
        session,
        opts(async () => true)
      )
    ).toBe(true);
    const asMod = mod as Parameters<typeof isPreviewApiAllowed>[1];
    expect(await isPreviewApiAllowed('/api/v1/me', asMod, opts())).toBe(true);
  });

  // [IS_PREVIEW, DATABASE_ENVIRONMENT, gated]. Only an explicit non-production database is gated.
  const envs: [string | undefined, string | undefined, boolean][] = [
    ['true', 'non-production', true],
    ['true', ' Non-Production ', true],
    ['true', 'production', false],
    ['true', undefined, false],
    ['true', 'staging', false],
    [undefined, 'non-production', false],
    ['false', 'non-production', false],
    [undefined, undefined, false],
  ];

  it.each(envs)('IS_PREVIEW=%s DATABASE_ENVIRONMENT=%s: gated=%s', async (p, d, gated) => {
    const env: NodeJS.ProcessEnv = { NODE_ENV: 'test', IS_PREVIEW: p, DATABASE_ENVIRONMENT: d };
    expect(isDevDatabasePreview(env)).toBe(gated);
    expect(await isPreviewApiAllowed('/api/v1/me', anon, opts(refuse, env))).toBe(!gated);
    expect(await isPreviewApiAllowed('/api/v1/me', session, opts(refuse, env))).toBe(!gated);
  });
});
