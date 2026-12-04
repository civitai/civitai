import { env } from '$env/dynamic/private';

const trimSlash = (value: string) => (value.endsWith('/') ? value.slice(0, -1) : value);

/** The main app's public origin (`CIVITAI_APP_URL`, else civitai.com), without a trailing slash. */
const publicBase = () => trimSlash(env.CIVITAI_APP_URL || 'https://civitai.com');

/**
 * The main app's origin for server-to-server calls, without a trailing slash: its in-cluster address
 * (`CIVITAI_INTERNAL_URL`, the moderator app's variable too) when set, else the public one. Not
 * `civitaiSiteUrl()` (`site-url.ts`), which is where links players follow go.
 */
export function mainAppBase(): string {
  return env.CIVITAI_INTERNAL_URL ? trimSlash(env.CIVITAI_INTERNAL_URL) : publicBase();
}

/** Whether `mainAppBase()` is the in-cluster address. */
export const mainAppIsInternal = (): boolean => !!env.CIVITAI_INTERNAL_URL;

/** The main app's public origin, without a trailing slash: what its exchanged tokens name as `aud`. */
export const mainAppPublicOrigin = (): string => new URL(publicBase()).origin;

/** The public host, for a call to the in-cluster address, so the request looks like it arrived on the public site. */
export const mainAppPublicHost = (): string => new URL(publicBase()).host;
