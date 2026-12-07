// The one session resource Knights exchanges for, as both sides must spell it. The hub's tests register
// it, and the site's test (src/server/utils/__tests__/set-nsfw-level-exchange.test.ts) checks the real
// endpoint's `exchange` config against it, so the two cannot drift apart unnoticed.
export const KNIGHTS_RATING_PATH = '/api/mod/image/set-nsfw-level';
export const KNIGHTS_CLIENT_ID = 'knights';
