// Package-owned env schema for @civitai/buzz. BUZZ_ENDPOINT is the base URL of the
// buzz service; required in prod, optional in dev (mirrors the app's server-schema slice).
// BUZZ_CLIENT_ID, BUZZ_CLIENT_SECRET and BUZZ_RESOURCE are the app's auth-hub service client and the
// buzz service's resource there: set together, every request carries the client's token.
import * as z from 'zod';

const isProd = process.env.NODE_ENV === 'production';

const schema = z
  .object({
    BUZZ_ENDPOINT: isProd ? z.url() : z.url().optional(),
    BUZZ_CLIENT_ID: z.string().min(1).optional(),
    BUZZ_CLIENT_SECRET: z.string().min(1).optional(),
    BUZZ_RESOURCE: z.url().optional(),
  })
  .refine(
    (env) =>
      new Set([env.BUZZ_CLIENT_ID, env.BUZZ_CLIENT_SECRET, env.BUZZ_RESOURCE].map((v) => !!v))
        .size === 1,
    { error: 'BUZZ_CLIENT_ID, BUZZ_CLIENT_SECRET and BUZZ_RESOURCE are set together or not at all' }
  );

function buildEnv() {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    throw new Error(
      '[@civitai/buzz] Invalid environment variables:\n' + z.prettifyError(parsed.error)
    );
  }
  const {
    BUZZ_CLIENT_ID: clientId,
    BUZZ_CLIENT_SECRET: clientSecret,
    BUZZ_RESOURCE: resource,
  } = parsed.data;
  return {
    endpoint: parsed.data.BUZZ_ENDPOINT,
    isProd,
    serviceClient:
      clientId && clientSecret && resource ? { clientId, clientSecret, resource } : null,
  };
}

export type BuzzConfig = ReturnType<typeof buildEnv>;

// Lazy + memoized: a bare import never touches process.env, so build/test/scripts don't
// throw. Validation runs only when a client first resolves the endpoint.
let _env: BuzzConfig | undefined;
export function loadBuzzEnv(): BuzzConfig {
  return (_env ??= buildEnv());
}
