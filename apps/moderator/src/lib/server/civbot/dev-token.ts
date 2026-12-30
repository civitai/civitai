import { dev } from '$app/environment';
import { env } from '$env/dynamic/private';

/**
 * Development only: a Civitai API key the test chat runs on in place of the moderator's CivBot token,
 * which the main app mints only where CivBot's OAuth client is set up. As the main app's `CIVBOT_DEV_TOKEN`.
 */
export function civBotDevToken(): string | null {
  return dev ? env.CIVBOT_DEV_TOKEN || null : null;
}
