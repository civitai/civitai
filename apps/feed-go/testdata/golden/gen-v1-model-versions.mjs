// Writes v1-model-versions/visibility.json: GET /api/v1/model-versions/[id] for every caller x version
// visibility state (FEED_GO_V1_MODEL_VERSIONS_SERVE_CREDENTIAL, DESIGN.md §37.5).
//
//   node apps/feed-go/testdata/golden/gen-v1-model-versions.mjs
//
// Everything is SYNTHETIC: invented ids. Each case names a caller (the credential the request carries
// and the user getApiAuthSession resolves it to) and a version state (its status filter, `poi`, its
// and its model's availability), and the answer: the status, whether the version statement carried
// the Published filter, and whether the handler set `private, no-store`.
//
// The `expect` written here is a transcription of src/pages/api/v1/model-versions/[id].ts (status
// from restModeratorViewer, getHiddenModelVersionIds over restOwnerOrModeratorViewer, the no-store
// rule of resModelVersionDetails). It is NOT trusted as is: the REAL Node handler is run over every
// case by src/tests/api/v1/model-versions/private-visibility.test.ts (until the handler's deletion,
// DESIGN.md §20.8: the file is a frozen record since), which required the handler's
// answer to equal `expect` (and prints the handler's answer on a mismatch). feed-go is held to the same
// file by apps/feed-go/internal/v1models/modelversion_golden_test.go. Nothing here is derived from
// feed-go.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'v1-model-versions');

const OWNER = 1001;
const USERS = {
  owner: { id: OWNER, isModerator: false },
  stranger: { id: 9, isModerator: false },
  moderator: { id: 1, isModerator: true },
};

// kind: how the request carries its credential. `session` a session cookie, `full-key` a full-scope
// personal key in the Authorization header, `token-full-key` the same key as `?token=`, `scoped-key` a
// ModelsRead personal key, `oauth-token` a full-scope OAuth client token. `anonymous` carries none.
const CALLERS = {
  anonymous: { kind: 'anonymous', user: null },
  'session-stranger': { kind: 'session', user: 'stranger' },
  'session-owner': { kind: 'session', user: 'owner' },
  'session-moderator': { kind: 'session', user: 'moderator' },
  'full-key-stranger': { kind: 'full-key', user: 'stranger' },
  'full-key-owner': { kind: 'full-key', user: 'owner' },
  'full-key-moderator': { kind: 'full-key', user: 'moderator' },
  'token-full-key-owner': { kind: 'token-full-key', user: 'owner' },
  'token-full-key-moderator': { kind: 'token-full-key', user: 'moderator' },
  'scoped-key-owner': { kind: 'scoped-key', user: 'owner' },
  'scoped-key-moderator': { kind: 'scoped-key', user: 'moderator' },
  'oauth-token-moderator': { kind: 'oauth-token', user: 'moderator' },
};

// published: the version passes the statement's Published filter (status, publish time, the model's
// status); false: it exists but the filter drops it.
const VERSIONS = {
  published: { published: true, poi: false, availability: 'Public', modelAvailability: 'Public' },
  unpublished: { published: false, poi: false, availability: 'Public', modelAvailability: 'Public' },
  poi: { published: true, poi: true, availability: 'Public', modelAvailability: 'Public' },
  'private-version': { published: true, poi: false, availability: 'Private', modelAvailability: 'Public' },
  'private-model': { published: true, poi: false, availability: 'Public', modelAvailability: 'Private' },
  'poi-unpublished': { published: false, poi: true, availability: 'Public', modelAvailability: 'Public' },
};

// The transcription (see the header): withModeratorRightsFor keeps a moderator's rights on a session
// or a full-scope personal key (an OAuth client's token is no personal key); restOwnerOrModeratorViewer
// is the user on those credentials and no one otherwise.
const FULL_USER = new Set(['session', 'full-key', 'token-full-key']);
function expected(caller, v) {
  const user = caller.user ? USERS[caller.user] : null;
  const viewer = user && FULL_USER.has(caller.kind) ? user : null;
  const moderator = !!viewer?.isModerator;
  const filtered = !moderator;
  const notFound = { status: 404, filtered, noStore: false, body: { error: 'Model not found' } };
  if (filtered && !v.published) return notFound;
  const isPrivate = v.availability === 'Private' || v.modelAvailability === 'Private';
  if ((v.poi || isPrivate) && !(viewer && (viewer.isModerator || viewer.id === OWNER))) return notFound;
  return { status: 200, filtered, noStore: isPrivate };
}

const cases = [];
for (const [caller, c] of Object.entries(CALLERS)) {
  for (const [version, v] of Object.entries(VERSIONS)) {
    cases.push({ name: `${caller} / ${version}`, caller, version, expect: expected(c, v) });
  }
}

mkdirSync(OUT, { recursive: true });
writeFileSync(
  join(OUT, 'visibility.json'),
  JSON.stringify({ owner: OWNER, users: USERS, callers: CALLERS, versions: VERSIONS, cases }, null, 2) + '\n'
);
console.log(`wrote ${cases.length} cases to ${join(OUT, 'visibility.json')}`);
