import { matchWebhookToken } from '~/server/utils/webhook-token';
import { getBaseUrl } from '~/server/utils/url-helpers';

/** Where the request's bearer token was read: the Authorization header or the `?token=` query. */
export type BearerTransport = 'header' | 'query';

/**
 * `token` is exactly what `readRequestBearerToken` returns. `transport` is the branch it was read in:
 * `header` whenever the Authorization header is set (even when it has no token part, and then the
 * query is not read), `query` when a non-empty `?token=` other than the webhook token is the token,
 * and undefined otherwise.
 *
 * apps/feed-go/internal/auth/keytransport.go (RequestBearerCredential) is the Go port: both are held
 * to apps/feed-go/testdata/personal-key-auth/cases.json.
 */
export type RequestBearerCredential = {
  token: string | undefined;
  transport: BearerTransport | undefined;
};

type BearerRequest = { headers: { authorization?: string }; url?: string };

/** The request's bearer token and where it was read (see `RequestBearerCredential`). */
export function readRequestBearerCredential(req: BearerRequest): RequestBearerCredential {
  if (req.headers.authorization)
    return { token: req.headers.authorization.split(' ')[1], transport: 'header' };
  if (req.url) {
    const url = new URL(req.url, getBaseUrl());
    if (!matchWebhookToken(url.searchParams.get('token'))) {
      const token = url.searchParams.get('token') || undefined;
      return { token, transport: token === undefined ? undefined : 'query' };
    }
  }
  return { token: undefined, transport: undefined };
}

/** The request's API/bearer token: the Authorization header, or `?token=` other than the webhook token. */
export function readRequestBearerToken(req: BearerRequest): string | undefined {
  return readRequestBearerCredential(req).token;
}
