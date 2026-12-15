#!/usr/bin/env node

/** The /models and /music landing heroes (code name spotlight): cards over /api/mod/landing-spotlight-card/*. */

import { readFileSync } from 'fs';
import { basename, extname } from 'path';
import { API_KEY, API_URL, createCli } from './lib.mjs';

const cli = createCli(['writable', 'json']);
const { positional, flags, writable, fail, required, requiredInt, oneOf } = cli;

const help = `Usage:
  node spotlight.mjs card list --surface Models|Music [--json]
  node spotlight.mjs card cover <file>
  node spotlight.mjs card create --surface Models|Music --title <text> --cover <file|key> [--hook <text>] [--href <link>] [--buttons <json>] [--badges <json>] [--color <name>] [--song <id>] [--writable]
  node spotlight.mjs card update <id> [--title <text>] [--hook <text>] [--cover <file|key>] [--href <link>] [--buttons <json>] [--badges <json>] [--color <name>] [--song <id>] [--writable]
  node spotlight.mjs card enable <id> [--updated-at <iso>] [--writable]
  node spotlight.mjs card disable <id> [--writable]
  node spotlight.mjs card delete <id> [--writable]

  --surface   Which landing page: Models (/models) or Music (/music).
  card cover  Uploads an image or video (by extension) and prints its key; --cover takes a file or that key
              (with --cover-type video for a video key).
  --cover-id  Instead of --cover: an existing image a moderator or the official account uploaded, with
              --cover-url <its url> (from card list).
  --href      Where the whole card links: a site path (/models/123) or an https:// URL. "null" clears it.
  --buttons   JSON, up to 2: '[{"label":"Try it","href":"/generate","variant":"white","color":"dark"}]'.
              variant: filled light outline white (default: first filled, second light); color as for badges
              (default blue).
  --badges    JSON, up to 3: '[{"label":"New","color":"green"}]'; color is a theme colour name
              (dark gray red pink grape violet indigo blue cyan teal green lime yellow orange).
  --color     The hero panel's colour behind this card, a theme colour name as for badges (default indigo).
  --song      Music cards: the song's image id (the number in /images/<id>); the hero shows a play button
              for it. "null" clears it.
  --updated-at card enable: the version you reviewed (updatedAt from card list --json); default: the card's
              current version.
  --writable  Write. Without it, the command prints what it would send.

New and edited cards are never live. Your key may enable them; ordering, and deleting a live card, need a
moderator's signed-in session.`;

async function call(op, method, payload = {}) {
  const query = method === 'GET' ? `?${new URLSearchParams(payload)}` : '';
  const response = await fetch(`${API_URL}/api/mod/landing-spotlight-card/${op}${query}`, {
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

const surface = () => oneOf('surface', required('surface'), ['Models', 'Music']);

const VIDEO_TYPES = { '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime' };
const IMAGE_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

/** Uploads a file the way the site does (presign, then PUT) and returns the cover input for it. */
async function uploadCover(file) {
  const ext = extname(file).toLowerCase();
  const contentType = VIDEO_TYPES[ext] ?? IMAGE_TYPES[ext];
  if (!contentType) fail(`unsupported cover file type ${ext}; use an image or mp4/webm/mov`);
  const presign = await fetch(`${API_URL}/api/v1/image-upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename: basename(file), contentType }),
  });
  if (!presign.ok) fail(`upload refused: ${presign.status} ${(await presign.text()).slice(0, 300)}`);
  const { id: key, uploadURL } = await presign.json();
  const put = await fetch(uploadURL, {
    method: 'PUT',
    headers: { 'Content-Type': contentType },
    body: readFileSync(file),
  });
  if (!put.ok) fail(`upload failed: ${put.status}`);
  return { url: key, type: VIDEO_TYPES[ext] ? 'video' : 'image' };
}

const isFile = (value) => {
  try {
    readFileSync(value, { flag: 'r' });
    return true;
  } catch {
    return false;
  }
};

/** --cover as a file (uploaded only with --writable) or a key, or --cover-id with --cover-url. */
async function coverInput() {
  if (flags['cover-id'] !== undefined)
    return { id: requiredInt('cover-id'), url: required('cover-url') };
  const cover = flags.cover;
  if (cover === undefined) return undefined;
  if (!isFile(cover)) return { url: cover, type: flags['cover-type'] ?? 'image' };
  return writable ? uploadCover(cover) : { url: `<upload of ${cover}>`, type: 'image' };
}

const json = (name) => {
  if (flags[name] === undefined) return undefined;
  try {
    return JSON.parse(flags[name]);
  } catch {
    fail(`--${name} must be JSON, e.g. '[{"label":"New","color":"green"}]'`);
  }
};

async function cardContent() {
  const fields = {
    title: flags.title,
    hook: flags.hook,
    href: flags.href === 'null' ? null : flags.href,
    buttons: json('buttons'),
    badges: json('badges'),
    color: flags.color,
    songId: flags.song === 'null' ? null : flags.song,
    cover: await coverInput(),
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

const cardId = () => {
  const id = Number(positional[2]);
  if (!Number.isInteger(id) || id <= 0) fail('give the card id');
  return id;
};

async function writeCard(op, payload) {
  if (!writable) return cli.dryRun(`landing-spotlight-card ${op}`, payload);
  const card = await call(op, 'POST', payload);
  if (flags.json) return console.log(JSON.stringify(card, null, 2));
  console.log(
    `${op}: card ${card.id}${
      'live' in card ? ` ${card.live ? 'LIVE' : 'not live'}${card.skipReason ? ` (${card.skipReason})` : ''}` : ''
    }`
  );
}

cli.dispatch(
  {
    'card list': async () => {
      const { items } = await call('list', 'GET', { surface: surface() });
      if (flags.json) return console.log(JSON.stringify(items, null, 2));
      if (!items.length) return console.log('No spotlight cards.');
      for (const card of items)
        console.log(
          `#${card.id} pos ${card.position} ${card.live ? 'LIVE' : card.enabled ? 'on  ' : 'off '} "${
            card.title
          }"${card.href ? ` → ${card.href}` : ''} ${card.color} buttons ${card.buttons.length} badges ${
            card.badges.length
          } cover ${card.cover?.id ?? 'none'}${card.songId ? ` song ${card.songId}` : ''}${card.skipReason ? `  (skipped: ${card.skipReason})` : ''}`
        );
    },
    'card cover': async () => {
      const file = positional[2];
      if (!file || !isFile(file)) fail('give the path of an image or video file');
      if (!writable) return cli.dryRun('image-upload', { file });
      console.log(JSON.stringify(await uploadCover(file)));
    },
    'card create': async () => {
      const payload = { surface: surface(), ...(await cardContent()) };
      if (payload.title === undefined) fail('--title is required');
      if (payload.cover === undefined) fail('--cover (or --cover-id with --cover-url) is required');
      await writeCard('create', payload);
    },
    'card update': async () => {
      const changes = await cardContent();
      if (!Object.keys(changes).length) fail('give at least one field to change');
      await writeCard('update', { id: cardId(), ...changes });
    },
    'card enable': async () => {
      const id = cardId();
      let updatedAt = flags['updated-at'];
      if (!updatedAt) {
        for (const surface of ['Models', 'Music']) {
          const { items } = await call('list', 'GET', { surface });
          updatedAt ??= items.find((card) => card.id === id)?.updatedAt;
        }
        if (!updatedAt) fail(`card ${id} not found`);
      }
      await writeCard('enable', { id, updatedAt });
    },
    'card disable': () => writeCard('disable', { id: cardId() }),
    'card delete': () => writeCard('delete', { id: cardId() }),
  },
  help
);
