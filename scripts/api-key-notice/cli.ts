import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { NOTICE_MIN_INTERVAL_MS, sendEmailStrict } from '@civitai/email';
import { runScriptAndExit } from '../lib/run-as-script';
import {
  DATE_PATTERN,
  Ledger,
  acquireLock,
  buildLookupSql,
  buildPlan,
  maskEmail,
  parseKeyList,
  parseLookup,
  parseNoticeText,
  readLedgerState,
  renderNotice,
  sendPlan,
  type Plan,
} from './notice';

const USAGE = `Usage (see scripts/api-key-notice/README.md):
  pnpm run tsscript scripts/api-key-notice/cli.ts --dir <run folder> --sql
  pnpm run tsscript scripts/api-key-notice/cli.ts --dir <run folder> [--date "December 15th"] [--sentence off]
  pnpm run tsscript scripts/api-key-notice/cli.ts --dir <run folder> --date "..." --test-to <address> [--user <id>] --send
  pnpm run tsscript scripts/api-key-notice/cli.ts --dir <run folder> --date "..." [--limit N] --send`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function printPlan(plan: Plan) {
  const reasons = new Map<string, number>();
  for (const s of plan.skipped) reasons.set(s.reason, (reasons.get(s.reason) ?? 0) + 1);
  const keyCount = plan.emails.reduce((n, e) => n + e.keys.length, 0);
  console.log(`Emails to send: ${plan.emails.length} (naming ${keyCount} keys)`);
  console.log(`  with the optional sentence: ${plan.emails.filter((e) => e.withSentence).length}`);
  console.log(
    `  naming more than one key:   ${plan.emails.filter((e) => e.keys.length > 1).length}`
  );
  console.log(`Keys skipped: ${plan.skipped.length}`);
  for (const [reason, n] of reasons) console.log(`  ${reason}: ${n}`);
  if (plan.emails.length) {
    console.log('\nuserId\temail\tkeyIds\tversion');
    for (const e of plan.emails) {
      const version = `${e.keys.length > 1 ? 'many' : 'one'}, ${
        e.withSentence ? 'with' : 'without'
      } sentence`;
      console.log(
        `${e.userId}\t${maskEmail(e.email)}\t${e.keys.map((k) => k.keyId).join(',')}\t${version}`
      );
    }
  }
  if (plan.skipped.length) {
    console.log('\nkeyId\tuserId\tskipped because');
    for (const s of plan.skipped) console.log(`${s.keyId}\t${s.userId ?? '-'}\t${s.reason}`);
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      dir: { type: 'string' },
      sql: { type: 'boolean', default: false },
      date: { type: 'string' },
      sentence: { type: 'string', default: 'auto' },
      send: { type: 'boolean', default: false },
      'test-to': { type: 'string' },
      user: { type: 'string' },
      limit: { type: 'string' },
    },
  });
  if (!values.dir) throw new Error(USAGE);
  const dir = resolve(values.dir);
  // Member data must not land in the repo, where a stray `git add` would publish it.
  const fromRepo = relative(resolve(__dirname, '../..'), dir);
  if (!fromRepo.startsWith('..') && !isAbsolute(fromRepo))
    throw new Error('--dir must be outside the repository');
  if (values.sentence !== 'auto' && values.sentence !== 'off')
    throw new Error('--sentence takes "auto" (per key) or "off" (none in this run)');

  const keys = parseKeyList(readFileSync(join(dir, 'keys.txt'), 'utf8'));
  if (values.sql) {
    const path = join(dir, 'lookup.sql');
    writeFileSync(path, buildLookupSql(keys.map((k) => k.keyId)));
    console.log(`Wrote ${path} for ${keys.length} keys. Run it read-only into lookup.json:`);
    console.log(
      `  node .claude/skills/postgres-query/query.mjs --prod --json --file ${path} > ${join(
        dir,
        'lookup.json'
      )}`
    );
    return;
  }

  // A real send holds the folder before it reads the ledger, so two runs can't plan the same owners.
  const lock = values.send && !values['test-to'] ? acquireLock(dir) : undefined;
  try {
    await run(values, dir, keys);
  } finally {
    if (lock && existsSync(lock)) unlinkSync(lock);
  }
}

async function run(
  values: {
    date?: string;
    sentence?: string;
    send?: boolean;
    'test-to'?: string;
    user?: string;
    limit?: string;
  },
  dir: string,
  keys: ReturnType<typeof parseKeyList>
) {
  const text = parseNoticeText(readFileSync(join(dir, 'text.json'), 'utf8'));
  const rows = parseLookup(readFileSync(join(dir, 'lookup.json'), 'utf8'));
  const ledger = new Ledger(dir);
  const plan = buildPlan({
    keys,
    rows,
    ledger: readLedgerState(ledger.read()),
    sentence: values.sentence === 'off' ? 'off' : 'auto',
  });
  printPlan(plan);

  const date = values.date ?? 'December 15th';
  if (values.date && !DATE_PATTERN.test(values.date))
    throw new Error('--date must look like "December 15th"');

  // Previews of exactly what each owner would get, for reading before a send.
  const previews = join(dir, 'preview');
  mkdirSync(previews, { recursive: true });
  for (const e of plan.emails) {
    const m = renderNotice(text, {
      username: e.username,
      keyNames: e.keys.map((k) => k.keyName),
      date,
      withSentence: e.withSentence,
    });
    writeFileSync(join(previews, `${e.userId}.html`), m.html);
    writeFileSync(join(previews, `${e.userId}.txt`), `Subject: ${m.subject}\n\n${m.text}`);
  }
  console.log(
    `\nPreviews: ${previews}${values.date ? '' : ' (dated "December 15th" until --date is given)'}`
  );

  if (!values.send) {
    console.log('\nDry run: nothing sent. Add --send to send.');
    return;
  }
  if (!values.date) throw new Error('--send needs --date, e.g. --date "December 15th"');

  if (values['test-to']) {
    const pick = values.user
      ? plan.emails.find((e) => e.userId === Number(values.user))
      : plan.emails[0];
    if (!pick) throw new Error('No planned email to copy (check --user)');
    const m = renderNotice(text, {
      username: pick.username,
      keyNames: pick.keys.map((k) => k.keyName),
      date,
      withSentence: pick.withSentence,
    });
    await sendEmailStrict({
      to: values['test-to'],
      ...m,
      tags: { template: 'apiKeyOffNotice', mailClass: 'transactional', campaign: 'test' },
    });
    console.log(
      `\nTest copy of user ${pick.userId}'s email sent to the test address. Ledger unchanged.`
    );
    return;
  }

  const limit = values.limit ? Number(values.limit) : Infinity;
  const result = await sendPlan({
    plan,
    text,
    date,
    ledger,
    limit,
    sleep,
    intervalMs: NOTICE_MIN_INTERVAL_MS,
    log: (line) => console.log(line),
    send: async (m) => {
      await sendEmailStrict({
        ...m,
        tags: { template: 'apiKeyOffNotice', mailClass: 'transactional' },
      });
    },
  });
  console.log(`\nSent: ${result.sent.length}`);
  if (result.stoppedAt) {
    const { userId, keyIds, error } = result.stoppedAt;
    throw new Error(
      `Stopped on a mail error (${error}) at user ${userId}, keys ${keyIds.join(
        ','
      )}. Recorded as failed; nothing after it was sent.`
    );
  }
}

void runScriptAndExit(main);
