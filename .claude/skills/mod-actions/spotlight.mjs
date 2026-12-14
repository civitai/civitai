#!/usr/bin/env node

/** The /models and /music landing heroes (code name spotlight) over /api/mod/landing-spotlight/*. */

import { API_KEY, API_URL, createCli } from './lib.mjs';

const cli = createCli(['writable', 'json', 'launch', 'no-launch', 'article']);
const { positional, flags, writable, fail, required, requiredInt, oneOf } = cli;

const help = `Usage:
  node spotlight.mjs list --surface Models|Music [--json]
  node spotlight.mjs resolve --surface Models|Music --url <link> [--article] [--json]
  node spotlight.mjs create --surface Models --title <text> --model <id> --cover <imageId> [--version <id>] [--article <id>] [--hook <text>] [--launch] [--writable]
  node spotlight.mjs create --surface Music --title <text> --song <id> [--hook <text>] [--writable]
  node spotlight.mjs update <id> [--title <text>] [--hook <text>] [--model <id> | --song <id>] [--version <id>] [--cover <imageId>] [--article <id>] [--launch | --no-launch] [--writable]
  node spotlight.mjs disable <id> [--writable]
  node spotlight.mjs delete <id> [--writable]

  --surface   Which landing page: Models (/models) or Music (/music).
  --url       resolve: a civitai link on any domain, or its path: /models/<id>[?modelVersionId=<id>] (Models),
              /images/<id> (Music), /articles/<id> with --article (Models). Prints whether create would take it
              and why not, and on Models the image ids create accepts as --cover. Writes nothing.
  --model     Models: a published model owned by the Civitai official account.
  --cover     Models: the official account's published PG image on that model, or one in its civitai.com showcase.
  --version   Models: a published version of the model; "Open in generator" opens it (default: the model's first published version).
  --article   Models: a published article, linked as "Read the launch".
  --launch    Models: show the "New launch" pill.
  --song      Music: a song (its image id) by any creator, published, open to signed-out viewers, rated PG.
              A Music row shows the song's own cover; --cover, --version, --article and --launch are refused.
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
    throw new Error(
      `${response.status}: ${body.message ?? body.error ?? text.slice(0, 300)}${
        issues ? ` (${issues})` : ''
      }`
    );
  }
  return body;
}

const rowId = () => {
  const id = Number(positional[1]);
  if (!Number.isInteger(id) || id <= 0) fail('give the spotlight row id');
  return id;
};
const int = (name) => (flags[name] === undefined ? undefined : requiredInt(name));
const surface = () => oneOf('surface', required('surface'), ['Models', 'Music']);

/** The content flags given, by the API's field names; undefined ones are left out. */
function content() {
  if (flags.model !== undefined && flags.song !== undefined)
    fail('give --model or --song, not both');
  const launch = flags.launch ? true : flags['no-launch'] ? false : undefined;
  const fields = {
    title: flags.title,
    hook: flags.hook,
    entityId: int('model') ?? int('song'),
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
      const { items } = await call('list', 'GET', { surface: surface() });
      if (flags.json) return console.log(JSON.stringify(items, null, 2));
      if (!items.length) return console.log('No spotlight rows.');
      for (const row of items)
        console.log(
          `#${row.id} pos ${row.position} ${row.enabled ? 'LIVE' : 'off '} "${row.title}" ${
            row.entityType
          } ${row.entityId}${row.coverImageId ? ` cover ${row.coverImageId}` : ''}${
            row.skipReason ? `  (skipped: ${row.skipReason})` : ''
          }`
        );
    },
    resolve: async () => {
      const result = await call('resolve', 'GET', {
        surface: surface(),
        url: required('url'),
        target: flags.article ? 'article' : 'entity',
      });
      if (flags.json) return console.log(JSON.stringify(result, null, 2));
      const verdict = result.eligible ? 'can be featured' : `cannot: ${result.reasons.join('; ')}`;
      if (result.kind === 'article')
        return console.log(`article ${result.id} "${result.title}": ${verdict}`);
      console.log(
        `${result.kind} ${result.entityId} "${result.name}" (${result.type}, ${result.status}) by ${
          result.owner.username ?? result.owner.id
        }${result.modelVersionId ? ` version ${result.modelVersionId}` : ''}: ${verdict}`
      );
      if (result.kind === 'model')
        console.log(
          `covers: ${result.coverCandidates.map((cover) => cover.id).join(', ') || 'none'}`
        );
      else console.log(`cover: ${result.songCover?.id ?? 'none'}`);
    },
    create: async () => {
      const isMusic = surface() === 'Music';
      const payload = {
        surface: surface(),
        entityType: isMusic ? 'Image' : 'Model',
        ...content(),
      };
      const requiredFields = isMusic
        ? [
            ['title', 'title'],
            ['entityId', 'song'],
          ]
        : [
            ['title', 'title'],
            ['entityId', 'model'],
            ['coverImageId', 'cover'],
          ];
      for (const [field, flag] of requiredFields)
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
