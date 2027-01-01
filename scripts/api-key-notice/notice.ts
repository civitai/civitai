import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { escape as escapeHtml } from 'he';
import { renderEmailShell } from '@civitai/email';
import { renderNoticeMarkdown } from '~/server/email/notice-markdown';

/**
 * Emails the owner of each listed API key that has been switched off (`expiresAt` in the past). The
 * wording is not in this repo: it comes from a text file in the run folder (see README.md), so one
 * command serves any notice of this kind.
 */

// ---- input ----

export type SentenceOverride = 'yes' | 'no';
export type KeyInput = { keyId: number; sentence?: SentenceOverride };

/** One key id per line, optionally `,yes` / `,no` to force the optional sentence for that key. */
export function parseKeyList(content: string): KeyInput[] {
  const seen = new Set<number>();
  const keys: KeyInput[] = [];
  content.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.replace(/#.*/, '').trim();
    if (!line) return;
    const [idPart, overridePart, ...rest] = line.split(',').map((s) => s.trim());
    if (rest.length || !/^\d+$/.test(idPart))
      throw new Error(`Line ${i + 1}: expected "<key id>" or "<key id>,yes|no"`);
    if (overridePart !== undefined && overridePart !== 'yes' && overridePart !== 'no')
      throw new Error(`Line ${i + 1}: the override must be "yes" or "no"`);
    const keyId = Number(idPart);
    if (seen.has(keyId)) throw new Error(`Line ${i + 1}: key ${keyId} is listed twice`);
    seen.add(keyId);
    keys.push({ keyId, sentence: overridePart as SentenceOverride | undefined });
  });
  return keys;
}

/** The read-only lookup for the listed keys. It never selects the key value. */
export function buildLookupSql(keyIds: number[]) {
  if (!keyIds.length) throw new Error('No key ids');
  return `SELECT
  k.id AS "keyId",
  k.name AS "keyName",
  k.type::text AS "type",
  k."clientId" IS NOT NULL AS "hasClient",
  k."workerDeviceId" IS NOT NULL AS "hasWorkerDevice",
  (k."expiresAt" IS NOT NULL AND k."expiresAt" <= now()) AS "switchedOff",
  ((COALESCE(k."tokenScopeWide", k."tokenScope") & 1) = 1) AS "canReadEmail",
  u.id AS "userId",
  u.username AS "username",
  u.email AS "email",
  u."deletedAt" IS NOT NULL AS "deleted"
FROM "ApiKey" k
JOIN "User" u ON u.id = k."userId"
WHERE k.id IN (${keyIds.map((id) => Math.trunc(id)).join(', ')});
`;
}

export type LookupRow = {
  keyId: number;
  keyName: string;
  type: string;
  hasClient: boolean;
  hasWorkerDevice: boolean;
  switchedOff: boolean;
  /** The key carried the read-profile-and-email scope (TokenScope.UserRead, bit 0). */
  canReadEmail: boolean;
  userId: number;
  username: string | null;
  email: string | null;
  deleted: boolean;
};

/** The `--json` output of the postgres-query skill: `{ rows: [...] }`. */
export function parseLookup(content: string): LookupRow[] {
  const parsed = JSON.parse(content) as { rows?: LookupRow[] };
  if (!Array.isArray(parsed.rows)) throw new Error('Lookup file has no "rows" array');
  return parsed.rows.map((r) => ({ ...r, keyId: Number(r.keyId), userId: Number(r.userId) }));
}

// ---- ledger ----

export type LedgerEntry =
  | { type: 'claim'; claimId: string; userId: number; keyIds: number[]; at: string }
  | { type: 'sent'; claimId: string; at: string }
  | { type: 'failed'; claimId: string; at: string; error: string };

export type KeyLedgerState = 'sent' | 'unclear';

/**
 * A key is `sent` once a claim naming it has a `sent` entry, and `unclear` when the claim has no
 * outcome (the process stopped between writing the claim and recording the result, so the email
 * may or may not have gone). Keys of a `failed` claim are free to send again.
 */
export function readLedgerState(entries: LedgerEntry[]) {
  const outcome = new Map<string, 'sent' | 'failed'>();
  for (const e of entries) if (e.type !== 'claim') outcome.set(e.claimId, e.type);
  const keys = new Map<number, KeyLedgerState>();
  for (const e of entries) {
    if (e.type !== 'claim') continue;
    const result = outcome.get(e.claimId);
    if (result === 'failed') continue;
    for (const keyId of e.keyIds) {
      if (keys.get(keyId) === 'sent') continue;
      keys.set(keyId, result === 'sent' ? 'sent' : 'unclear');
    }
  }
  return keys;
}

export class Ledger {
  readonly path: string;
  constructor(folder: string) {
    this.path = join(folder, 'ledger.jsonl');
  }
  read(): LedgerEntry[] {
    if (!existsSync(this.path)) return [];
    return readFileSync(this.path, 'utf8')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as LedgerEntry);
  }
  /** Appended and flushed to disk before returning, so a claim is durable before its send starts. */
  append(entry: LedgerEntry) {
    const fd = openSync(this.path, 'a');
    try {
      writeSync(fd, JSON.stringify(entry) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
}

/** Holds the run folder for one run at a time; a second concurrent run fails to start. */
export function acquireLock(folder: string) {
  const path = join(folder, '.lock');
  let fd: number;
  try {
    fd = openSync(path, 'wx');
  } catch {
    throw new Error(`Another run holds ${path}. If none is running, delete it and try again.`);
  }
  writeSync(fd, String(process.pid));
  closeSync(fd);
  return path;
}

// ---- plan ----

export type SkipReason =
  | 'not found'
  | 'still active'
  | 'not a User key'
  | 'has clientId'
  | 'has workerDeviceId'
  | 'owner has no email'
  | 'owner account deleted'
  | 'already sent'
  | 'unclear: may have been sent';

export type PlannedKey = { keyId: number; keyName: string; withSentence: boolean };
export type PlannedEmail = {
  userId: number;
  username: string | null;
  email: string;
  keys: PlannedKey[];
  /** The optional sentence is kept when any of the owner's keys could show the email address. */
  withSentence: boolean;
};

export type Plan = {
  emails: PlannedEmail[];
  skipped: { keyId: number; userId?: number; reason: SkipReason }[];
};

export function skipReason(row: LookupRow): SkipReason | undefined {
  if (!row.switchedOff) return 'still active';
  if (row.type !== 'User') return 'not a User key';
  if (row.hasClient) return 'has clientId';
  if (row.hasWorkerDevice) return 'has workerDeviceId';
  if (row.deleted) return 'owner account deleted';
  if (!row.email?.trim()) return 'owner has no email';
  return undefined;
}

export function buildPlan({
  keys,
  rows,
  ledger,
  sentence,
}: {
  keys: KeyInput[];
  rows: LookupRow[];
  ledger: Map<number, KeyLedgerState>;
  /** `off` leaves the optional sentence out of every email in the run. */
  sentence: 'auto' | 'off';
}): Plan {
  const byId = new Map(rows.map((r) => [r.keyId, r]));
  const emails = new Map<number, PlannedEmail>();
  const skipped: Plan['skipped'] = [];
  for (const input of keys) {
    const row = byId.get(input.keyId);
    if (!row) {
      skipped.push({ keyId: input.keyId, reason: 'not found' });
      continue;
    }
    const state = ledger.get(row.keyId);
    const reason =
      skipReason(row) ??
      (state === 'sent'
        ? 'already sent'
        : state === 'unclear'
        ? 'unclear: may have been sent'
        : undefined);
    if (reason) {
      skipped.push({ keyId: row.keyId, userId: row.userId, reason });
      continue;
    }
    const withSentence =
      sentence === 'off' ? false : input.sentence ? input.sentence === 'yes' : row.canReadEmail;
    const email = emails.get(row.userId) ?? {
      userId: row.userId,
      username: row.username,
      email: row.email!.trim(),
      keys: [],
      withSentence: false,
    };
    email.keys.push({ keyId: row.keyId, keyName: row.keyName, withSentence });
    email.withSentence ||= withSentence;
    emails.set(row.userId, email);
  }
  return { emails: [...emails.values()], skipped };
}

// ---- text ----

export type NoticeVariant = { subject: string; markdown: string };
/** `one`: the email names one key. `many`: it names two or more. */
export type NoticeText = { one: NoticeVariant; many: NoticeVariant; eyebrow?: string };

const OPTIONAL = /\[\[optional\]\]([\s\S]*?)\[\[\/optional\]\]/g;

export function parseNoticeText(content: string): NoticeText {
  const text = JSON.parse(content) as NoticeText;
  for (const v of ['one', 'many'] as const) {
    if (!text[v]?.subject || !text[v]?.markdown)
      throw new Error(`Text file needs ${v}.subject and ${v}.markdown`);
  }
  return text;
}

const NUMBER_WORDS = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
];

/** `"a"`, `"a" and "b"`, `"a", "b" and "c"`. */
export function joinKeyNames(names: string[], quote: (s: string) => string) {
  const quoted = names.map((n) => `"${quote(n)}"`);
  return quoted.length < 2
    ? quoted.join('')
    : `${quoted.slice(0, -1).join(', ')} and ${quoted.at(-1)}`;
}

/** Keeps or drops each `[[optional]]…[[/optional]]` span, and tidies the spaces a dropped one leaves. */
export function applyOptional(template: string, withSentence: boolean) {
  return template
    .replace(OPTIONAL, (_, inner: string) => (withSentence ? inner : ''))
    .replace(/ {2,}/g, ' ')
    .replace(/ +\n/g, '\n');
}

/** Fills `{username}`, `{keys}`, `{count}` and `{date}`, each value passed through `quote`. */
function fillValues(
  template: string,
  { username, keyNames, date }: { username: string; keyNames: string[]; date: string },
  quote: (s: string) => string
) {
  return template
    .replace(/\{username\}/g, () => quote(username))
    .replace(/\{keys\}/g, () => joinKeyNames(keyNames, quote))
    .replace(/\{count\}/g, () => NUMBER_WORDS[keyNames.length] ?? String(keyNames.length))
    .replace(/\{date\}/g, () => quote(date));
}

export function renderNotice(
  text: NoticeText,
  {
    username,
    keyNames,
    date,
    withSentence,
  }: { username: string | null; keyNames: string[]; date: string; withSentence: boolean }
) {
  const variant = keyNames.length > 1 ? text.many : text.one;
  const values = { username: username || 'there', keyNames, date };
  const subject = fillValues(applyOptional(variant.subject, withSentence), values, (s) => s);
  const markdown = applyOptional(variant.markdown, withSentence);
  // Render the markdown first and fill the values escaped after, so a name can't add markup.
  const body = fillValues(renderNoticeMarkdown(markdown), values, escapeHtml);
  const html = renderEmailShell({
    header: escapeHtml(subject),
    body,
    icon: '🔑',
    accent: 'blue',
    eyebrow: text.eyebrow ? escapeHtml(text.eyebrow) : undefined,
  });
  return { subject, html, text: fillValues(markdown, values, (s) => s) };
}

export const DATE_PATTERN =
  /^(January|February|March|April|May|June|July|August|September|October|November|December) ([1-9]|[12]\d|3[01])(st|nd|rd|th)$/;

// ---- output ----

export function maskEmail(email: string) {
  const [local, domain = ''] = email.split('@');
  const dot = domain.lastIndexOf('.');
  const host = dot > 0 ? domain.slice(0, dot) : domain;
  const tld = dot > 0 ? domain.slice(dot) : '';
  return `${local.slice(0, 1)}***@${host.slice(0, 1)}***${tld}`;
}

// ---- send ----

export type SendOne = (message: {
  to: string;
  subject: string;
  html: string;
  text: string;
}) => Promise<void>;

/**
 * Sends the plan one email at a time. Each claim is on disk before its send starts; a failed send is
 * recorded as failed and stops the run, so one mail-server error never turns into many.
 */
export async function sendPlan({
  plan,
  text,
  date,
  ledger,
  send,
  limit = Infinity,
  sleep,
  intervalMs = 500,
  log = () => undefined,
}: {
  plan: Plan;
  text: NoticeText;
  date: string;
  ledger: Pick<Ledger, 'append'>;
  send: SendOne;
  limit?: number;
  sleep?: (ms: number) => Promise<unknown>;
  intervalMs?: number;
  log?: (line: string) => void;
}) {
  const sent: number[] = [];
  for (const email of plan.emails.slice(0, limit)) {
    if (sent.length && sleep) await sleep(intervalMs);
    const claimId = randomUUID();
    const keyIds = email.keys.map((k) => k.keyId);
    ledger.append({
      type: 'claim',
      claimId,
      userId: email.userId,
      keyIds,
      at: new Date().toISOString(),
    });
    const message = renderNotice(text, {
      username: email.username,
      keyNames: email.keys.map((k) => k.keyName),
      date,
      withSentence: email.withSentence,
    });
    try {
      await send({ to: email.email, ...message });
    } catch (e) {
      // The transport's message can carry the address: record only the error class.
      const error = (e as Error)?.name ?? 'Error';
      ledger.append({ type: 'failed', claimId, at: new Date().toISOString(), error });
      return { sent, stoppedAt: { userId: email.userId, keyIds, error } };
    }
    ledger.append({ type: 'sent', claimId, at: new Date().toISOString() });
    sent.push(email.userId);
    log(`sent user ${email.userId} keys ${keyIds.join(',')}`);
  }
  return { sent, stoppedAt: undefined };
}
