// DO NOT MERGE. Demo-only stand-in for the data platform's connector relay, for the FP live read
// preview demo. It answers only on a preview deployment that reads a non-production database
// (`isDevDatabasePreview`), and signs with a TEST key derived from a public seed string: anyone can
// sign as it, so nothing outside this demo may ever trust it.
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { isDevDatabasePreview } from '~/server/auth/preview-access';

// Copies of live-read.ts's pins (importing them would make an import cycle with connConfig).
const CONN_ISSUER = 'conn.data.civitai.com';
const CONN_SCHEMAS = {
  comment: 'urn:schema:data.civitai.com:comment@v1',
  count: 'urn:schema:conn.data.civitai.com:comment-count@v1',
  view: 'urn:schema:conn.data.civitai.com:view@v1',
};
const CONN_VIEWS = {
  list: 'urn:conn.data.civitai.com:views/feature-comments.list',
  count: 'urn:conn.data.civitai.com:views/feature-comments.count',
};

export const isFpDemoStubEnabled = () => isDevDatabasePreview();

const TEST_ONLY_SEED = createHash('sha256')
  .update('fp-live-read DEMO TEST-ONLY signing key, public')
  .digest();
const TEST_ONLY_PRIVATE_KEY = createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), TEST_ONLY_SEED]),
  format: 'der',
  type: 'pkcs8',
});
export const FP_DEMO_TEST_ONLY_PUBLIC_X = createPublicKey(TEST_ONLY_PRIVATE_KEY).export({
  format: 'jwk',
}).x as string;
const kid = createHash('sha256')
  .update(`{"crv":"Ed25519","kty":"OKP","x":"${FP_DEMO_TEST_ONLY_PUBLIC_X}"}`)
  .digest('base64url');

/**
 * The in-app relay base URL: the server calls itself, so the preview sign-in never sees it.
 * Next standalone binds $HOSTNAME (the pod), not loopback.
 */
export const fpDemoStubUrl = () =>
  `http://${process.env.HOSTNAME || '127.0.0.1'}:${process.env.PORT ?? 3000}/api/dev/fp-stub-relay`;

const SUBJECT = 'urn:data.civitai.com:feature-pages/features/demo-live-read';
// CommentV3 rows from scripts/demo/fp-live-read-seed.sql. 4055387 is hidden on civitai, so the read
// drops it; 4055385 carries markup that must render as plain text.
const COMMENTS = [
  {
    id: 4055384,
    authorName: 'Demo author A',
    text: 'Love that comments now come straight from the data platform.',
    at: '2026-12-06T15:00:00Z',
  },
  {
    id: 4055385,
    authorName: 'Demo author B',
    text: 'Does this show <b>bold</b> & <script>alert(1)</script>? It should print as plain text.',
    at: '2026-12-06T15:05:00Z',
  },
  {
    id: 4055386,
    authorName: 'Demo author A',
    text: 'Second reply, newest first.',
    at: '2026-12-06T15:10:00Z',
  },
  {
    id: 4055387,
    authorName: 'Demo author B',
    text: 'A moderator hid this one on civitai; the live read must drop it.',
    at: '2026-12-06T15:15:00Z',
  },
].map((c) => ({ ...c, subject: SUBJECT }));

// One process-wide switch for the tamper control. Per pod: with more than one replica, a flip
// reaches only the pod that served it.
let tamper = false;
export const setFpDemoTamper = (on: boolean) => {
  tamper = on;
};

const canon = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
};
const rev = (body: unknown) => createHash('sha256').update(canon(body)).digest('hex').slice(0, 16);

function signed(
  urn: string,
  schema: string,
  body: Record<string, unknown>,
  seq: string,
  meta = {}
) {
  const e = { urn, schemas: [schema], rev: rev(body), body };
  const header = Buffer.from(JSON.stringify({ alg: 'EdDSA', iss: CONN_ISSUER, kid })).toString(
    'base64url'
  );
  const payload = Buffer.from(canon({ ...e, seq })).toString('base64url');
  const sig = sign(null, Buffer.from(`${header}.${payload}`), TEST_ONLY_PRIVATE_KEY).toString(
    'base64url'
  );
  return { ...e, meta: { ...meta, signing: { seq, jws: `${header}..${sig}` } } };
}

/** The entities one `/subscribe` query answers, tampered after signing when the control is on. */
export function fpDemoStubAnswer(query: URLSearchParams) {
  const seq = String(Date.now()).padStart(16, '0');
  const schema = query.get('schema');
  if (schema === CONN_SCHEMAS.view)
    return Object.values(CONN_VIEWS).map((urn) => ({
      urn,
      schemas: [CONN_SCHEMAS.view],
      rev: '1',
      body: { urn },
    }));
  const args = JSON.parse(query.get('view_args') ?? '{}') as {
    subject?: string;
    after?: string;
    limit?: number;
  };
  const mine = COMMENTS.filter((c) => c.subject === args.subject).sort(
    (a, b) => b.at.localeCompare(a.at) || b.id - a.id
  );
  let entities: ReturnType<typeof signed>[];
  if (query.get('view') === CONN_VIEWS.count) {
    const hash = createHash('sha256').update(String(args.subject)).digest('hex').slice(0, 24);
    entities = [
      signed(
        `urn:conn.data.civitai.com:comment-counts/${hash}`,
        CONN_SCHEMAS.count,
        { subject: args.subject, count: mine.length },
        seq
      ),
    ];
  } else {
    const start = args.after ? mine.findIndex((c) => String(c.id) === args.after) + 1 : 0;
    entities = mine.slice(start, start + (args.limit ?? 20)).map((c) =>
      signed(
        `urn:conn.data.civitai.com:comments/${c.id}`,
        CONN_SCHEMAS.comment,
        {
          subject: c.subject,
          author: { h1: `h1-${c.id}` },
          authorName: c.authorName,
          text: c.text,
          at: c.at,
        },
        seq,
        { after: String(c.id) }
      )
    );
  }
  const first = entities[0]?.body as Record<string, unknown> | undefined;
  if (tamper && first && typeof first.count === 'number') first.count += 1;
  else if (tamper && first && typeof first.text === 'string') first.text += '!';
  return entities;
}
