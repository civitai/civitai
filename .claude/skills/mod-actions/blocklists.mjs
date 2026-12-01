#!/usr/bin/env node

/**
 * Moderator blocklists (the moderator app's /blocklists page) over /api/mod/blocklist/*.
 *
 * Commands:
 *   list <type> [--contains <text>]             Entries of one list
 *   add <type> <entry...> [--confirm-impact]    Add entries (dry run unless --writable)
 *   remove <type> <entry...>                    Remove entries (dry run unless --writable)
 */

import { API_KEY, API_URL, createCli } from './lib.mjs';

const cli = createCli(['writable', 'json', 'confirm-impact']);
const { positional, flags, writable, fail } = cli;

const help = `Usage:
  node blocklists.mjs list <type> [--contains <text>] [--json]
  node blocklists.mjs add <type> <entry...> [--confirm-impact] [--writable] [--json]
  node blocklists.mjs remove <type> <entry...> [--writable] [--json]

  <type>             The list, as the /blocklists tabs name it: ProfanityWord, ProfanityBenignWord, ...
  --contains <text>  list: only entries holding this text, ignoring case and | marks.
  --confirm-impact   add, ProfanityWord: add even though the entries match allowed words.
  --writable         Write. Without it, add and remove print what they would send.

Entries are stored lowercase. A profanity entry may carry | at either end (a word-boundary mark);
remove it exactly as list prints it.`;

async function call(op, method, payload) {
  const query = method === 'GET' ? `?${new URLSearchParams(payload)}` : '';
  const response = await fetch(`${API_URL}/api/mod/blocklist/${op}${query}`, {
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
  if (!response.ok)
    throw new Error(`${response.status}: ${body.message ?? body.error ?? text.slice(0, 300)}`);
  return body;
}

const listType = () => positional[1] ?? fail('give the list type');
const entries = () => {
  const items = positional.slice(2);
  if (!items.length) fail('give at least one entry');
  return items;
};

async function edit(op, payload) {
  if (!writable) return cli.dryRun(`blocklist ${op}`, payload);
  const result = await call(op, 'POST', payload);
  if (flags.json) return console.log(JSON.stringify(result, null, 2));
  const stale = result.cacheStale ? ' (cache not cleared: old list may serve 5 minutes)' : '';
  console.log(`${op === 'add' ? 'Added' : 'Removed'} ${result.count} on ${result.type}${stale}`);
}

cli.dispatch(
  {
    list: async () => {
      const result = await call('list', 'GET', {
        type: listType(),
        ...(flags.contains ? { contains: flags.contains } : {}),
      });
      if (flags.json) return console.log(JSON.stringify(result, null, 2));
      const row = result.id === null ? 'no row yet: the shipped list applies' : `row ${result.id}`;
      console.log(`${result.type}: ${result.count} entries (${row})`);
      for (const entry of result.entries) console.log(entry);
    },
    add: () =>
      edit('add', {
        type: listType(),
        entries: entries(),
        ...(flags['confirm-impact'] ? { confirmImpact: true } : {}),
      }),
    remove: () => edit('remove', { type: listType(), entries: entries() }),
  },
  help
);
