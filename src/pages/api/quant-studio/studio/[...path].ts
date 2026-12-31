import { CacheTTL } from '~/server/common/constants';
import { logToAxiom } from '~/server/logging/client';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import { isQuantStudioOn } from '~/server/services/quant-studio.service';
import {
  forwardToStudio,
  sessionCookiesOf,
  studioOrigin,
} from '~/server/services/training-studio-forward.service';
import { AuthedEndpoint } from '~/server/utils/endpoint-helpers';
import { quantStudioUrl } from '~/utils/quant-studio-url';

/** The Studio routes the element reaches through this app, and the methods each takes. */
const QUANT_FORWARD_ROUTES: ReadonlyArray<[RegExp, readonly string[]]> = [
  [/^source$/, ['GET']],
  [/^quote$/, ['GET']],
  [/^quants$/, ['GET', 'POST']],
  [/^quants\/[\w-]{1,128}$/, ['GET']],
  [/^quants\/[\w-]{1,128}\/(download|share)$/, ['POST']],
];

// The header asks for the list on every page load, so a slow Studio must not hold those requests open.
const LIST_TIMEOUT_MS = 5_000;

const FAILURES = {
  unconfirmed: {
    status: 502,
    body: {
      message:
        "We couldn't reach Quant Studio. If you were starting a quant, check My quants before starting it again.",
    },
  },
  notStarted: {
    status: 403,
    body: { message: "That didn't go through. Reload the page and try again." },
  },
};

/**
 * The embedded Quant Studio's `studioServer` hook: forwards one of the Studio's routes,
 * `/api/<path>`, to the Studio's server as this user. Answers with the Studio's status and JSON body.
 */
export default AuthedEndpoint(
  async (req, res, user) => {
    res.setHeader('Cache-Control', 'no-store');
    const segments = req.query.path;
    const route = Array.isArray(segments) ? segments.join('/') : '';
    const methods = QUANT_FORWARD_ROUTES.find(([pattern]) => pattern.test(route))?.[1];
    if (!methods) return res.status(404).json({ error: 'Not found' });
    if (!methods.includes(req.method ?? ''))
      return res.status(405).json({ error: 'Method not allowed' });
    if (req.method === 'POST' && !req.headers['content-type']?.startsWith('application/json'))
      return res.status(415).json({ error: 'Expected JSON' });

    if (!(await isQuantStudioOn(user)))
      return res.status(403).json({ message: 'Quant Studio is not available yet.' });

    const sessionCookies = sessionCookiesOf(req.headers.cookie, req.headers.host);
    if (!sessionCookies) return res.status(401).json({ message: 'Sign in again to continue.' });

    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(req.query)) {
      if (key === 'path') continue;
      for (const v of Array.isArray(value) ? value : [value])
        if (v !== undefined) params.append(key, v);
    }
    const search = params.size ? `?${params}` : '';

    // Most users have never made a quant.
    const isList = route === 'quants' && req.method === 'GET';
    const quantsKey = `${REDIS_KEYS.CACHES.USER_QUANTS}:${user.id}` as const;
    const downKey = `${REDIS_KEYS.CACHES.USER_QUANTS_DOWN}:${user.id}` as const;
    if (isList) {
      const [known, down] = await Promise.all(
        [quantsKey, downKey].map((key) => redis.get(key).catch(() => null))
      );
      if (known === 'none') return res.status(200).json([]);
      if (down)
        return res
          .status(503)
          .json({ message: 'Your quants could not be loaded. Try again soon.' });
    }
    if (route === 'quants' && req.method === 'POST')
      await Promise.all([
        redis.set(quantsKey, 'some', { EX: CacheTTL.hour }).catch(() => null),
        redis.del(downKey).catch(() => null),
      ]);

    const { status, body, upstreamStatus } = await forwardToStudio({
      route,
      method: req.method!,
      search,
      body: req.method === 'POST' ? req.body : undefined,
      sessionCookies,
      origin: studioOrigin(quantStudioUrl()),
      failures: FAILURES,
      timeoutMs: isList ? LIST_TIMEOUT_MS : undefined,
    });
    if (isList && status >= 500)
      await redis.set(downKey, '1', { EX: CacheTTL.xs }).catch(() => null);
    if (status >= 500)
      logToAxiom({
        name: 'quant-studio-forward-failed',
        type: 'error',
        userId: user.id,
        route,
        status,
        payload: upstreamStatus === undefined ? undefined : { upstreamStatus },
      });
    // NX: a list read before a submit must not hide the quant that submit started.
    if (isList && status === 200 && Array.isArray(body) && !body.length)
      await redis.set(quantsKey, 'none', { EX: CacheTTL.md, NX: true }).catch(() => null);
    return res.status(status).json(body);
  },
  ['GET', 'POST']
);
