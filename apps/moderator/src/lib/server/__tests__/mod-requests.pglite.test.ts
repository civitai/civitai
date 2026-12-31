import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { freshPglite } from '../../../test/pglite';
import { executableSchemaSql, pgliteDialect } from './abuse-detection-pglite.harness';

/** `mod-requests/schema.sql` and the service, against a real in-process Postgres. */

const client = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('../moderator-db', () => ({ getModeratorDb: () => client.db }));
vi.mock('../db', () => ({ dbRead: {}, dbWrite: {} }));

import {
  answerRequest,
  createRequest,
  createRequestSchema,
  isMissingTable,
  listAgentRequests,
  listRequestsFor,
  withdrawRequest,
} from '../mod-requests.service';

const HERE = dirname(fileURLToPath(import.meta.url));
const DDL = executableSchemaSql(
  readFileSync(join(HERE, '../../../../mod-requests/schema.sql'), 'utf8')
);

const AGENT = 'ag_0123456789abcdef';
const ALEX = { id: 7, username: 'alex' };
const SAM = { id: 8, username: 'sam' };

const input = (over: Record<string, unknown> = {}) =>
  createRequestSchema.parse({
    key: 'same-picture',
    agent: AGENT,
    title: 'Is this a copy?',
    body: 'Two pictures look alike.',
    links: [{ label: 'Open the picture', url: 'https://civitai.com/images/1' }],
    options: [
      { id: 'yes', label: 'Yes' },
      { id: 'no', label: 'No' },
    ],
    ...over,
  });

const answer = (requestId: string, user: typeof ALEX, option = 'yes', note = '') =>
  answerRequest({ requestId, user, option, note });

const openFor = async (userId: number) => (await listRequestsFor(userId)).open;
const only = async () => (await listAgentRequests({ agent: AGENT, limit: 10 }))[0];

let pg: PGlite;
beforeEach(async () => {
  pg = await freshPglite();
  client.db = new Kysely({ dialect: pgliteDialect(pg) });
});

describe('before the tables exist', () => {
  it('reports a missing table rather than another failure', async () => {
    const err = await listRequestsFor(ALEX.id).catch((e) => e);
    expect(isMissingTable(err)).toBe(true);
  });
});

describe('with the tables applied', () => {
  beforeEach(async () => {
    await pg.exec(DDL);
  });

  it('applies twice', async () => {
    await expect(pg.exec(DDL)).resolves.toBeDefined();
  });

  it('asks once per key, and refuses a different request under the same key', async () => {
    const due = { dueAt: '2027-01-04T18:00:00Z' };
    expect(await createRequest(input(due))).toBe('created');
    expect(await createRequest(input(due))).toBe('exists');
    expect(await createRequest(input({ ...due, title: 'Another question' }))).toBe('conflict');
    expect(await openFor(ALEX.id)).toHaveLength(1);
  });

  it('closes when enough different moderators have answered', async () => {
    await createRequest(input({ answersNeeded: 2 }));
    const [{ id }] = await openFor(ALEX.id);

    expect(await answer(id, ALEX)).toEqual({ ok: true });
    expect(await answer(id, ALEX, 'no')).toEqual({ ok: true });
    expect((await only()).closed_at).toBeNull();
    expect(await openFor(ALEX.id)).toHaveLength(0);
    expect((await openFor(SAM.id))[0].answerCount).toBe(1);

    expect(await answer(id, SAM)).toEqual({ ok: true });
    expect((await only()).close_reason).toBe('answered');
    expect(await answer(id, { id: 9, username: 'kim' })).toMatchObject({ ok: false, status: 409 });
  });

  it('keeps every answer row when a moderator changes their mind, also after closing', async () => {
    await createRequest(input());
    const [{ id }] = await openFor(ALEX.id);
    await answer(id, ALEX, 'yes', 'first look');
    expect(await answer(id, ALEX, 'no')).toEqual({ ok: true });

    expect((await only()).answers.map((a) => [a.username, a.option, a.note])).toEqual([
      ['alex', 'yes', 'first look'],
      ['alex', 'no', ''],
    ]);
    const { answered } = await listRequestsFor(ALEX.id);
    expect(answered.map((r) => r.mine?.option)).toEqual(['no']);
    await expect(pg.query(`UPDATE mod_request_answer SET option_id = 'yes'`)).rejects.toThrow(
      /append-only/
    );
  });

  it('shows a request for one moderator to nobody else, and takes no answer from them', async () => {
    await createRequest(input({ assignedUserId: ALEX.id, allowNote: false }));
    expect(await openFor(SAM.id)).toHaveLength(0);
    const [request] = await openFor(ALEX.id);
    expect(request.forYou).toBe(true);
    expect(await answer(request.id, SAM)).toMatchObject({ ok: false, status: 404 });
    expect(await answer(request.id, ALEX, 'yes', 'a note')).toMatchObject({ status: 400 });
    expect((await only()).answers).toHaveLength(0);
    expect(await answer(request.id, ALEX)).toEqual({ ok: true });
  });

  it('refuses an answer the request does not offer', async () => {
    await createRequest(input());
    const [{ id }] = await openFor(ALEX.id);
    expect(await answer(id, ALEX, 'maybe')).toMatchObject({ ok: false, status: 400 });
  });

  it('lets only the agent that asked take a request back', async () => {
    await createRequest(input());
    const [{ id }] = await openFor(ALEX.id);
    const other = 'ag_ffffffffffffffff';
    expect(await withdrawRequest({ key: 'same-picture', agent: other })).toBe(false);
    expect(await listAgentRequests({ agent: other, limit: 10 })).toHaveLength(0);
    expect(await withdrawRequest({ key: 'same-picture', agent: AGENT })).toBe(true);
    expect(await openFor(ALEX.id)).toHaveLength(0);
    expect(await answer(id, ALEX)).toMatchObject({ ok: false, status: 409 });
  });

  it('drops a request nobody answered after 30 days', async () => {
    await createRequest(input());
    const [{ id }] = await openFor(ALEX.id);
    await pg.query(`UPDATE mod_request SET expires_at = expires_at - interval '29 days'`);
    expect(await openFor(ALEX.id)).toHaveLength(1);
    await pg.query(`UPDATE mod_request SET expires_at = expires_at - interval '1 day'`);
    expect(await openFor(ALEX.id)).toHaveLength(0);
    expect(await answer(id, ALEX)).toMatchObject({ ok: false, status: 409 });
  });

  it('lists the nearest due date first and undated requests last', async () => {
    await createRequest(input({ key: 'undated', title: 'undated' }));
    await createRequest(input({ key: 'later', title: 'later', dueAt: '2027-02-01T00:00:00Z' }));
    await createRequest(input({ key: 'soon', title: 'soon', dueAt: '2027-01-02T00:00:00Z' }));
    expect((await openFor(ALEX.id)).map((r) => r.title)).toEqual(['soon', 'later', 'undated']);
  });
});

describe('what a request may contain', () => {
  const parse = (over: Record<string, unknown>) =>
    createRequestSchema.safeParse({ ...input(), ...over }).success;

  it.each([
    'http://civitai.com/images/1',
    'https://civitai.com.example.com/images/1',
    'https://example.com/?u=civitai.com',
    'https://user:pw@civitai.com/',
    'javascript:alert(1)',
  ])('refuses the link %s', (url) => {
    expect(parse({ links: [{ label: 'Open', url }] })).toBe(false);
  });

  it('accepts links to our own addresses', () => {
    const urls = ['https://civitai.red/images/1', 'https://moderator.civitai.com/reports'];
    expect(parse({ links: urls.map((url) => ({ label: 'Open', url })) })).toBe(true);
  });

  it('refuses repeated option ids, and several answers from one named moderator', () => {
    const twice = { id: 'yes', label: 'Yes' };
    expect(parse({ options: [twice, twice] })).toBe(false);
    expect(parse({ assignedUserId: 7, answersNeeded: 2 })).toBe(false);
  });
});
