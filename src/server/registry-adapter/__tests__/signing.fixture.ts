/**
 * A signed entity from ANOTHER implementation of the signing extension (the dotnet registry that
 * serves `schemas.civitai.com`), captured 2026-12-05 from the public registry's
 * `GET /subscribe?schema=urn:schema:civitai.com:service@v1`, with that signer's public JWKS from
 * `https://schemas.civitai.com/.well-known/jwks.json`. Copied byte for byte from the wire: the
 * cross-implementation check that this adapter's canonical JSON and verifier agree with it.
 * Public data only; no private key is involved.
 */
import type { Entity } from '~/server/registry-adapter/protocol';

export const LIVE_SIGNED_ENTITY: Entity = JSON.parse(
  '{"urn":"urn:schemas.civitai.com:services/search","schemas":["urn:schema:civitai.com:service@v1"],"rev":"7438c3d812db34c1","body":{"name":"Schema search","kind":"search","description":"Finds schemas by what they are about. Answers with the listings closest in meaning to the query, closest first, as JSON: { results: [{ listing, schema, score }] }.","reads":"urn:schema:schemas.civitai.com:listing@v1","endpoint":"https://schemas.civitai.com/search","parameters":{"q":"What to look for, in plain words.","limit":"How many results at most. 10 unless given."}},"meta":{"signing":{"seq":"2026-11-16T15:00:00.000Z","jws":"eyJhbGciOiJFZERTQSIsImlzcyI6InNjaGVtYXMuY2l2aXRhaS5jb20iLCJraWQiOiJFZ2M1WDR5RUVnTG1DLVk4aGdFS0RVRlg5RjlXVzFFZ0pKVDFGdFg5b0lRIn0..0EyhTEyeroh_gX99awoGE42wIH7nh7kRrjNVm-cN9TKdaZHJLvLilMWnkJNuRX0rcObrgy1FDSDPxPnfO6MCCQ"}}}'
);

export const LIVE_JWKS: { keys: Array<Record<string, unknown>> } = JSON.parse(
  '{"keys":[{"kty":"OKP","crv":"Ed25519","kid":"Egc5X4yEEgLmC-Y8hgEKDUFX9F9WW1EgJJT1FtX9oIQ","x":"NCZbmMsqSVyUMIz_9HOmrQxmDoCrm1RW5cxRnXS4n0U"}]}'
);
