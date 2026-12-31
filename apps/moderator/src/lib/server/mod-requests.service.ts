import { sql, type Generated } from 'kysely';
import { z } from 'zod';
import { getModeratorDb } from './moderator-db';
import { int4Id } from './query';

export type RequestLink = { label: string; url: string };
export type RequestOption = { id: string; label: string };
type CloseReason = 'answered' | 'withdrawn';

/** Hand-declared: the tables are hand-applied (`apps/moderator/mod-requests/schema.sql`), not pulled. */
export type ModRequestTables = {
  mod_request: {
    id: Generated<string>;
    key: string;
    created_by: string;
    title: string;
    body: string;
    links: RequestLink[];
    options: RequestOption[];
    answers_needed: Generated<number>;
    assigned_user_id: number | null;
    allow_note: Generated<boolean>;
    due_at: Date | null;
    created_at: Generated<Date>;
    expires_at: Generated<Date>;
    closed_at: Date | null;
    close_reason: CloseReason | null;
  };
  mod_request_answer: {
    id: Generated<string>;
    request_id: string;
    user_id: number;
    username: string;
    option_id: string;
    note: Generated<string>;
    created_at: Generated<Date>;
  };
};

const db = () => getModeratorDb().withTables<ModRequestTables>();

/** The tables are not usable here yet: absent (42P01) or not granted to this role (42501). */
export function isMissingTable(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === '42P01' || code === '42501';
}

const isCivitaiUrl = (value: string) => {
  try {
    const { protocol, hostname, username, password } = new URL(value);
    const ours = ['civitai.com', 'civitai.red'].some(
      (host) => hostname === host || hostname.endsWith(`.${host}`)
    );
    return protocol === 'https:' && ours && !username && !password;
  } catch {
    return false;
  }
};

const uniqueIds = (options: RequestOption[]) =>
  new Set(options.map((o) => o.id)).size === options.length;

export const requestKey = z.string().regex(/^[a-z0-9][a-z0-9-]{2,79}$/);
export const agentId = z.string().regex(/^ag_[0-9a-f]{16}$/);

export const createRequestSchema = z
  .object({
    key: requestKey.describe('Your own name for the request. Sending the same one again is safe.'),
    agent: agentId.describe('The agent that asks.'),
    title: z.string().trim().min(1).max(160).describe('One line.'),
    body: z.string().trim().min(1).max(4000).describe('Plain text: what is known, what is asked.'),
    links: z
      .array(
        z.object({
          label: z.string().trim().min(1).max(80),
          url: z
            .string()
            .max(2000)
            .refine(isCivitaiUrl, 'Links must be https on a Civitai address.'),
        })
      )
      .max(10)
      .default([])
      .describe('[{ label, url }], Civitai addresses only.'),
    options: z
      .array(
        z.object({
          id: z.string().regex(/^[a-z0-9-]{1,32}$/),
          label: z.string().trim().min(1).max(120),
        })
      )
      .min(2)
      .max(8)
      .refine(uniqueIds, 'Option ids must be unique.')
      .describe('[{ id, label }], the answer buttons.'),
    answersNeeded: z.number().int().min(1).max(5).default(1),
    assignedUserId: int4Id.optional().describe('Only this moderator sees the request.'),
    allowNote: z.boolean().default(true),
    dueAt: z.iso.datetime().optional(),
  })
  .refine((r) => !r.assignedUserId || r.answersNeeded === 1, {
    message: 'A request for one moderator needs one answer.',
    path: ['answersNeeded'],
  });

export type CreateRequest = z.output<typeof createRequestSchema>;

// jsonb does not keep key order, so stored and sent values are compared as tuples.
const fingerprint = (r: {
  agent: string;
  title: string;
  body: string;
  links: RequestLink[];
  options: RequestOption[];
  answersNeeded: number;
  assignedUserId: number | null;
  allowNote: boolean;
  dueAt: Date | string | null;
}) =>
  JSON.stringify([
    r.agent,
    r.title,
    r.body,
    r.links.map((l) => [l.label, l.url]),
    r.options.map((o) => [o.id, o.label]),
    r.answersNeeded,
    r.assignedUserId,
    r.allowNote,
    r.dueAt ? new Date(r.dueAt).getTime() : null,
  ]);

/** `conflict`: the key is taken by a different request. */
export async function createRequest(
  input: CreateRequest
): Promise<'created' | 'exists' | 'conflict'> {
  const inserted = await db()
    .insertInto('mod_request')
    .values({
      key: input.key,
      created_by: input.agent,
      title: input.title,
      body: input.body,
      links: sql`${JSON.stringify(input.links)}::jsonb`,
      options: sql`${JSON.stringify(input.options)}::jsonb`,
      answers_needed: input.answersNeeded,
      assigned_user_id: input.assignedUserId ?? null,
      allow_note: input.allowNote,
      due_at: input.dueAt ? new Date(input.dueAt) : null,
    })
    .onConflict((oc) => oc.column('key').doNothing())
    .returning('id')
    .executeTakeFirst();
  if (inserted) return 'created';

  const row = await db()
    .selectFrom('mod_request')
    .selectAll()
    .where('key', '=', input.key)
    .executeTakeFirstOrThrow();
  const same =
    fingerprint({
      agent: row.created_by,
      title: row.title,
      body: row.body,
      links: row.links,
      options: row.options,
      answersNeeded: row.answers_needed,
      assignedUserId: row.assigned_user_id,
      allowNote: row.allow_note,
      dueAt: row.due_at,
    }) ===
    fingerprint({
      ...input,
      assignedUserId: input.assignedUserId ?? null,
      dueAt: input.dueAt ?? null,
    });
  return same ? 'exists' : 'conflict';
}

/** Only the agent that asked may take a request back, and only while it is open. */
export async function withdrawRequest({ key, agent }: { key: string; agent: string }) {
  const result = await db()
    .updateTable('mod_request')
    .set({ closed_at: sql<Date>`now()`, close_reason: 'withdrawn' })
    .where('key', '=', key)
    .where('created_by', '=', agent)
    .where('closed_at', 'is', null)
    .where('expires_at', '>', sql<Date>`now()`)
    .executeTakeFirst();
  return result.numUpdatedRows > 0n;
}

/** One agent's requests, newest first, each with every answer row in the order given. */
export async function listAgentRequests(filter: { agent: string; key?: string; limit: number }) {
  let query = db()
    .selectFrom('mod_request')
    .select(['id', 'key', 'title', 'answers_needed', 'created_at', 'due_at'])
    .select(['expires_at', 'closed_at', 'close_reason'])
    .where('created_by', '=', filter.agent)
    .orderBy('id', 'desc')
    .limit(filter.limit);
  if (filter.key) query = query.where('key', '=', filter.key);
  const requests = await query.execute();
  const answers = requests.length
    ? await db()
        .selectFrom('mod_request_answer')
        .selectAll()
        .where(
          'request_id',
          'in',
          requests.map((r) => r.id)
        )
        .orderBy('id')
        .execute()
    : [];
  return requests.map(({ id, ...r }) => ({
    ...r,
    answers: answers
      .filter((a) => String(a.request_id) === String(id))
      .map((a) => ({
        userId: a.user_id,
        username: a.username,
        option: a.option_id,
        note: a.note,
        at: a.created_at,
      })),
  }));
}

export type ModeratorRequest = {
  id: string;
  title: string;
  body: string;
  links: RequestLink[];
  options: RequestOption[];
  answersNeeded: number;
  answerCount: number;
  forYou: boolean;
  allowNote: boolean;
  dueAt: Date | null;
  mine: { option: string; note: string; at: Date } | null;
};

const ANSWERED_SHOWN = 20;
const OPEN_SHOWN = 100;

/** What one moderator may see: open requests still waiting for them, and the latest they answered. Other
 *  moderators' answers are only ever a count. */
export async function listRequestsFor(userId: number) {
  const base = () =>
    db()
      .selectFrom('mod_request as r')
      .leftJoinLateral(
        (eb) =>
          eb
            .selectFrom('mod_request_answer as a')
            .select(['a.id as answer_id', 'a.option_id', 'a.note', 'a.created_at as answered_at'])
            .whereRef('a.request_id', '=', 'r.id')
            .where('a.user_id', '=', userId)
            .orderBy('a.id', 'desc')
            .limit(1)
            .as('mine'),
        (join) => join.onTrue()
      )
      .where((eb) =>
        eb.or([eb('r.assigned_user_id', 'is', null), eb('r.assigned_user_id', '=', userId)])
      )
      .select([
        'r.id',
        'r.title',
        'r.body',
        'r.links',
        'r.options',
        'r.answers_needed',
        'r.assigned_user_id',
        'r.allow_note',
        'r.due_at',
        'mine.option_id',
        'mine.note',
        'mine.answered_at',
      ])
      .select((eb) =>
        eb
          .selectFrom('mod_request_answer as c')
          .select((e) => e.fn.count<string>('c.user_id').distinct().as('n'))
          .whereRef('c.request_id', '=', 'r.id')
          .as('answer_count')
      );

  const [open, answered] = await Promise.all([
    base()
      .where('r.closed_at', 'is', null)
      .where('r.expires_at', '>', sql<Date>`now()`)
      .where('mine.answer_id', 'is', null)
      .orderBy(sql`r.due_at asc nulls last`)
      .orderBy('r.id')
      .limit(OPEN_SHOWN)
      .execute(),
    base()
      .where('mine.answer_id', 'is not', null)
      .orderBy('mine.answer_id', 'desc')
      .limit(ANSWERED_SHOWN)
      .execute(),
  ]);

  const toView = (r: (typeof open)[number]): ModeratorRequest => ({
    id: String(r.id),
    title: r.title,
    body: r.body,
    links: r.links,
    options: r.options,
    answersNeeded: r.answers_needed,
    answerCount: Number(r.answer_count ?? 0),
    forYou: r.assigned_user_id === userId,
    allowNote: r.allow_note,
    dueAt: r.due_at,
    mine:
      r.option_id && r.answered_at
        ? { option: r.option_id, note: r.note ?? '', at: r.answered_at }
        : null,
  });
  return { open: open.map(toView), answered: answered.map(toView) };
}

export type AnswerResult = { ok: true } | { ok: false; status: number; error: string };

const refuse = (status: number, error: string): AnswerResult => ({ ok: false, status, error });

export async function answerRequest(input: {
  requestId: string;
  user: { id: number; username: string };
  option: string;
  note: string;
}): Promise<AnswerResult> {
  const { requestId, user, option, note } = input;
  return db()
    .transaction()
    .execute(async (trx) => {
      const request = await trx
        .selectFrom('mod_request')
        .selectAll()
        .select(sql<boolean>`expires_at <= now()`.as('expired'))
        .where('id', '=', requestId)
        .where((eb) =>
          eb.or([eb('assigned_user_id', 'is', null), eb('assigned_user_id', '=', user.id)])
        )
        // Two moderators giving the last answer at once must not both find the request open.
        .forUpdate()
        .executeTakeFirst();
      if (!request) return refuse(404, 'This request no longer exists.');
      if (request.close_reason === 'withdrawn')
        return refuse(409, 'This request was taken back. No answer is needed.');
      if (request.expired && !request.closed_at)
        return refuse(409, 'This request has expired. No answer is needed.');
      if (!request.options.some((o) => o.id === option))
        return refuse(400, 'Pick one of the answers.');
      if (note && !request.allow_note) return refuse(400, 'This request takes no note.');

      const before = await trx
        .selectFrom('mod_request_answer')
        .select('user_id')
        .distinct()
        .where('request_id', '=', requestId)
        .execute();
      const answeredBefore = before.some((a) => a.user_id === user.id);
      if (request.closed_at && !answeredBefore)
        return refuse(409, 'Enough moderators have answered this one. Thank you!');

      await trx
        .insertInto('mod_request_answer')
        .values({
          request_id: requestId,
          user_id: user.id,
          username: user.username,
          option_id: option,
          note,
        })
        .execute();
      const answers = before.length + (answeredBefore ? 0 : 1);
      if (!request.closed_at && answers >= request.answers_needed)
        await trx
          .updateTable('mod_request')
          .set({ closed_at: sql<Date>`now()`, close_reason: 'answered' })
          .where('id', '=', requestId)
          .execute();
      return { ok: true };
    });
}
