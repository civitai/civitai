import { TRPCError } from '@trpc/server';
import {
  type BlocklistAddInput,
  type BlocklistAddRequest,
  type BlocklistEditResult,
  type BlocklistRemoveInput,
  type BlocklistRemoveRequest,
} from '@civitai/moderation';
import type { BlocklistType } from '~/server/common/enums';
import { getBlocklistDTO, type BlocklistDTO } from '~/server/services/blocklist.service';
import { moderatorApp } from '~/server/services/moderator-app.service';
import { hasModeratorPageAccess } from '~/server/services/moderator-grants';
import { asRefusal } from '~/server/utils/moderator-refusal';

// `/api/mod/blocklist/*`: a moderator's API key reaching the moderator app's blocklist edit
// (`blocklist-edit.ts` there, over the `blocklist-add` / `blocklist-remove` mod actions). The moderator
// app owns the checks on the entries; this holds the caller to the page grant, makes the edit as them,
// and reads the answer.

type Actor = { id: number; roles?: string[] };

export type BlocklistApiDeps = {
  hasPageAccess: (actor: Actor) => Promise<boolean>;
  read: (type: BlocklistType) => Promise<BlocklistDTO>;
  add: (input: BlocklistAddInput) => Promise<BlocklistEditResult>;
  remove: (input: BlocklistRemoveInput) => Promise<BlocklistEditResult>;
};

const defaultDeps: BlocklistApiDeps = {
  hasPageAccess: (actor) => hasModeratorPageAccess(actor, '/blocklists'),
  read: (type) => getBlocklistDTO({ type }),
  add: (input) => moderatorApp.blocklistAdd(input),
  remove: (input) => moderatorApp.blocklistRemove(input),
};

/** The `/blocklists` page grant, the one the moderator app's lists page requires. */
async function requirePage(actor: Actor, deps: BlocklistApiDeps) {
  if (!(await deps.hasPageAccess(actor)))
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Blocklists need access to the moderator app’s /blocklists page.',
    });
}

/** Entries of one list; `contains` matches ignoring case and `|` boundary marks. */
export async function listBlocklistAs(
  actor: Actor,
  { type, contains }: { type: BlocklistType; contains?: string },
  deps = defaultDeps
) {
  await requirePage(actor, deps);
  const { id, data } = await deps.read(type);
  const needle = contains?.toLowerCase().replace(/\|/g, '');
  const entries = needle
    ? data.filter((entry) => entry.toLowerCase().replace(/\|/g, '').includes(needle))
    : data;
  return { type, id: id ?? null, count: entries.length, entries };
}

// The acting moderator goes LAST: a request carrying its own `userId` must not move the edit, its mod
// activity row or its edit log entry onto another account.
export async function addBlocklistEntriesAs(
  actor: Actor,
  request: BlocklistAddRequest,
  deps = defaultDeps
) {
  await requirePage(actor, deps);
  const result = await deps.add({ ...request, userId: actor.id }).catch(asRefusal);
  return { type: request.type, ...result };
}

export async function removeBlocklistEntriesAs(
  actor: Actor,
  request: BlocklistRemoveRequest,
  deps = defaultDeps
) {
  await requirePage(actor, deps);
  const result = await deps.remove({ ...request, userId: actor.id }).catch(asRefusal);
  return { type: request.type, ...result };
}
