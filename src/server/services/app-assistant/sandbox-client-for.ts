import type { SandboxClient } from '@civitai/app-assistant';

/**
 * A client for App Assistant's sandbox service acting AS `userId`, on their own `sandbox` token
 * (minted per call; it throws when they have not consented to App Assistant). Null where the
 * sandbox service is not configured. Every server-side read of a user's sandboxes goes through
 * here: the source-repo save, and App Assistant's listing read (whether a key is one of their apps).
 */
export async function sandboxClientFor(args: {
  userId: number;
  impersonatedBy: number | null;
}): Promise<SandboxClient | null> {
  const { env } = await import('~/env/server');
  const baseUrl = env.APP_ASSISTANT_SANDBOX_URL;
  if (!baseUrl) return null;
  const [{ mintAppAssistantToken }, { createSandboxClient }] = await Promise.all([
    import('~/server/services/app-assistant/app-assistant.service'),
    import('@civitai/app-assistant'),
  ]);
  return createSandboxClient({
    baseUrl,
    getToken: async () => {
      const minted = await mintAppAssistantToken(args.userId, 'sandbox', args.impersonatedBy);
      if (!minted) throw new Error('no App Assistant consent');
      return minted.token;
    },
  });
}
