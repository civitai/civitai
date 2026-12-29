// Package-owned env schema for @civitai/buzz. BUZZ_ENDPOINT is the base URL of the
// buzz service; required in prod, optional in dev (mirrors the app's server-schema slice).
// BUZZ_RESOURCE is the buzz service's resource identifier at the auth hub, not its URL.
import { serviceClientFromEnv } from '@civitai/auth/service-token';
import * as z from 'zod';

const isProd = process.env.NODE_ENV === 'production';

const schema = z
  .object({
    BUZZ_ENDPOINT: isProd ? z.url() : z.url().optional(),
    BUZZ_RESOURCE: z.url().optional(),
    SERVICE_CLIENT_ID: z.string().min(1).optional(),
    SERVICE_CLIENT_SECRET: z.string().min(1).optional(),
    BUZZ_CLIENT_ID: z.string().min(1).optional(),
    BUZZ_CLIENT_SECRET: z.string().min(1).optional(),
  })
  .refine((env) => !env.BUZZ_RESOURCE || !!serviceClientFromEnv(env, 'BUZZ'), {
    error:
      'BUZZ_RESOURCE needs the service client: SERVICE_CLIENT_ID and SERVICE_CLIENT_SECRET (or BUZZ_CLIENT_ID and BUZZ_CLIENT_SECRET)',
  })
  .refine((env) => !!env.BUZZ_RESOURCE || (!env.BUZZ_CLIENT_ID && !env.BUZZ_CLIENT_SECRET), {
    error: 'BUZZ_CLIENT_ID and BUZZ_CLIENT_SECRET need BUZZ_RESOURCE',
  });

function buildEnv() {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    throw new Error(
      '[@civitai/buzz] Invalid environment variables:\n' + z.prettifyError(parsed.error)
    );
  }
  const resource = parsed.data.BUZZ_RESOURCE;
  const client = resource ? serviceClientFromEnv(parsed.data, 'BUZZ') : null;
  return {
    endpoint: parsed.data.BUZZ_ENDPOINT,
    isProd,
    serviceClient: client && resource ? { ...client, resource } : null,
  };
}

export type BuzzConfig = ReturnType<typeof buildEnv>;

// Lazy + memoized: a bare import never touches process.env, so build/test/scripts don't
// throw. Validation runs only when a client first resolves the endpoint.
let _env: BuzzConfig | undefined;
export function loadBuzzEnv(): BuzzConfig {
  return (_env ??= buildEnv());
}
