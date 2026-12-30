import {
  knowledgePath,
  readKnowledgeDocument,
  readKnowledgePersona,
  validateKnowledgeDocument,
  validateKnowledgePersona,
  type KnowledgeDocument,
  type KnowledgeFileKind,
  type KnowledgePersona,
} from '@civitai/shared/civbot';
import type { PermissionId, PermissionSet } from '$lib/permissions';

export const KNOWLEDGE_KIND_GRANT: Record<KnowledgeFileKind, PermissionId> = {
  document: 'civbot.knowledge.edit',
  persona: 'civbot.personas.edit',
  personaSite: 'civbot.personas.edit',
};

/**
 * The repo path for a file the moderator may write, or why not. The path is only ever built here, from a
 * kind, a checked id and a known host, and the kind's own grant is checked, so neither a crafted id nor a
 * restore can reach a file outside what the moderator holds.
 */
export function resolveKnowledgeFile(
  grants: PermissionSet,
  kind: KnowledgeFileKind,
  id: string,
  host?: string
): { ok: true; path: string } | { ok: false; error: string } {
  if (!grants[KNOWLEDGE_KIND_GRANT[kind]])
    return { ok: false, error: 'You do not have the permission to edit this file.' };
  const path = knowledgePath(kind, id, host);
  return path ? { ok: true, path } : { ok: false, error: 'That is not a knowledge file.' };
}

export function documentProblem(text: string): {
  document: KnowledgeDocument | null;
  invalid: string | null;
} {
  const read = readKnowledgeDocument(text);
  if (!read.ok) return { document: null, invalid: read.error };
  return { document: read.document, invalid: validateKnowledgeDocument(read.document) };
}

export function personaProblem(text: string): {
  persona: KnowledgePersona | null;
  invalid: string | null;
} {
  const read = readKnowledgePersona(text);
  if (!read.ok) return { persona: null, invalid: read.error };
  return { persona: read.persona, invalid: validateKnowledgePersona(read.persona) };
}
