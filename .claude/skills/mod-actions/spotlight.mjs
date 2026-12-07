#!/usr/bin/env node

/** The /models landing hero (code name spotlight) over /api/mod/landing-spotlight/*. */

import { API_KEY, API_URL, createCli } from './lib.mjs';

const cli = createCli(['writable', 'json', 'launch', 'no-launch']);
const { positional, flags, writable, fail, requiredInt } = cli;

const help = `Usage:
  node spotlight.mjs list [--json]
  node spotlight.mjs create --title <text> --model <id> --cover <imageId> [--version <id>] [--article <id>] [--hook <text>] [--launch] [--writable]
  node spotlight.mjs update <id> [--title <text>] [--hook <text>] [--model <id>] [--version <id>] [--cover <imageId>] [--article <id>] [--launch | --no-launch] [--writable]
  node spotlight.mjs disable <id> [--writable]
  node spotlight.mjs delete <id> [--writable]

  --model     A published model owned by the Civitai official account.
  --cover     The official account's published PG image on that model, or one in its civitai.com showcase.
  --version   A published version of the model; "Open in generator" opens it (default: the model's first published version).
  --article   A published article, linked as "Read the launch".
  --launch    Show the "New launch" pill.
  --writable  Write. Without it, the command prints what it would send.

New and edited rows are never live. Enabling and ordering need a moderator's signed-in session;
API keys and tokens are refused there.`;

async function call(op, method, payload = {}) {
  const query = method === 'GET' ? `?${new URLSearchParams(payload)}` : '';
  const response = await fetch(`${API_URL}/api/mod/landing-spotlight/${op}${query}`, {
    method,
    headers: { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
    ...(method === 'POST' ? { body: JSON.stringify(payload) } : {}),
  });
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { error: text.slice(0, 300) };
  }
  if (!response.ok) {
    const issues = body.issues?.map((i) => `${i.path?.join('.')}: ${i.message}`).join('; ');
    throw new Error(`${response.status}: ${body.message ?? body.error ?? text.slice(0, 300)}${issues ? ` (${issues})` : ''}`);
  }
  return body;
}

const rowId = () => {
  const id = Number(positional[1]);
  if (!Number.isInteger(id) || id <= 0) fail('give the spotlight row id');
  return id;
};
const int = (name) => (flags[name] === undefined ? undefined : requiredInt(name));

/** The content flags given, by the API's field names; undefined ones are left out. */
function content() {
  const launch = flags.launch ? true : flags['no-launch'] ? false : undefined;
  const fields = {
    title: flags.title,
    hook: flags.hook,
    // --model is the only entity type the API accepts so far.
    ...(flags.model !== undefined && { entityType: 'Model', entityId: requiredInt('model') }),
    modelVersionId: int('version'),
    coverImageId: int('cover'),
    articleId: int('article'),
    isLaunch: launch,
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

async function write(op, payload) {
  if (!writable) return cli.dryRun(`landing-spotlight ${op}`, payload);
  const result = await call(op, 'POST', payload);
  console.log(flags.json ? JSON.stringify(result, null, 2) : `${op}: row ${result.id}`);
}

cli.dispatch(
  {
    list: async () => {
      const { items } = await call('list', 'GET', { surface: 'Models' });
      if (flags.json) return console.log(JSON.stringify(items, null, 2));
      if (!items.length) return console.log('No spotlight rows.');
      for (const row of items)
        console.log(
          `#${row.id} pos ${row.position} ${row.enabled ? 'LIVE' : 'off '} "${row.title}" ${row.entityType} ${row.entityId} cover ${row.coverImageId}${
            row.skipReason ? `  (skipped: ${row.skipReason})` : ''
          }`
        );
    },
    create: async () => {
      const payload = { surface: 'Models', ...content() };
      for (const [field, flag] of [['title', 'title'], ['entityId', 'model'], ['coverImageId', 'cover']])
        if (payload[field] === undefined) fail(`--${flag} is required`);
      await write('create', payload);
    },
    update: async () => {
      const changes = content();
      if (!Object.keys(changes).length) fail('give at least one field to change');
      await write('update', { id: rowId(), ...changes });
    },
    disable: () => write('disable', { id: rowId() }),
    delete: () => write('delete', { id: rowId() }),
  },
  help
);
