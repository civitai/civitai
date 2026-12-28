import {
  KNOWLEDGE_ID_PATTERN,
  type KnowledgeDocument,
  type KnowledgeFileKind,
  type KnowledgePersona,
} from '@civitai/shared/civbot';
import type { PermissionSet } from '$lib/permissions';
import { documentProblem, personaProblem, resolveKnowledgeFile } from './knowledge-files';
import { recordModActivity } from '../mod-activity';
import {
  getBlobTexts,
  getCommitFiles,
  getFile,
  getTree,
  listCommits,
  writeFile,
  type RepoConfig,
  type WriteResult,
} from './knowledge-repo';

export type DocumentListing = {
  id: string;
  sha: string;
  document: KnowledgeDocument | null;
  /** Why the registry would skip the file; null when it reads. */
  invalid: string | null;
};

const DOCUMENT_FILE = /^documents\/([^/]+)\.md$/;

export async function listDocuments(config: RepoConfig): Promise<DocumentListing[]> {
  const files = (await getTree(config)).flatMap((entry) => {
    const match = DOCUMENT_FILE.exec(entry.path);
    return match ? [{ id: match[1]!, sha: entry.sha }] : [];
  });
  const texts = await getBlobTexts(
    config,
    files.map((file) => file.sha)
  );
  return files
    .map((file, index) => {
      const read = documentProblem(texts[index]!);
      return {
        ...file,
        ...read,
        invalid: KNOWLEDGE_ID_PATTERN.test(file.id)
          ? read.invalid
          : 'The file name is not a valid id, so it can only be edited in the repo',
      };
    })
    .sort((a, b) =>
      (a.document?.title ?? a.id).localeCompare(b.document?.title ?? b.id, 'en', {
        sensitivity: 'base',
      })
    );
}

export type PersonaListing = {
  id: string;
  sha: string | null;
  persona: KnowledgePersona | null;
  invalid: string | null;
  /** The hosts with a site prompt. */
  sites: string[];
};

const PERSONA_FILE = /^personas\/([^/]+)\.md$/;
const PERSONA_SITE_FILE = /^personas\/([^/]+)\/([^/]+)\.md$/;

export async function listPersonas(config: RepoConfig): Promise<PersonaListing[]> {
  const tree = await getTree(config);
  const byId = new Map<string, { sha: string | null; sites: string[] }>();
  const entry = (id: string) => {
    if (!byId.has(id)) byId.set(id, { sha: null, sites: [] });
    return byId.get(id)!;
  };
  for (const file of tree) {
    const persona = PERSONA_FILE.exec(file.path);
    if (persona) entry(persona[1]!).sha = file.sha;
    const site = PERSONA_SITE_FILE.exec(file.path);
    if (site) entry(site[1]!).sites.push(site[2]!);
  }
  const ids = [...byId.keys()].sort();
  const withSha = ids.filter((id) => byId.get(id)!.sha);
  const texts = await getBlobTexts(
    config,
    withSha.map((id) => byId.get(id)!.sha!)
  );
  const textOf = new Map(withSha.map((id, index) => [id, texts[index]!]));
  return ids.map((id) => {
    const { sha, sites } = byId.get(id)!;
    const text = textOf.get(id);
    const read =
      text === undefined ? { persona: null, invalid: 'No persona file' } : personaProblem(text);
    return {
      id,
      sha,
      sites: sites.sort(),
      ...read,
      invalid: KNOWLEDGE_ID_PATTERN.test(id)
        ? read.invalid
        : 'The file name is not a valid id, so it can only be edited in the repo',
    };
  });
}

export type DeletedDocument = {
  id: string;
  commitSha: string;
  date: string | null;
  author: string | null;
};

/**
 * Documents removed in the recent commits under `documents/` that are still absent from the tree. Older
 * deletions are restored from the document's own page by id.
 */
export async function recentlyDeletedDocuments(config: RepoConfig): Promise<DeletedDocument[]> {
  const [commits, tree] = await Promise.all([
    listCommits(config, 'documents', 30),
    getTree(config),
  ]);
  const present = new Set(tree.map((entry) => entry.path));
  const details = await getCommitFiles(
    config,
    commits.map((commit) => commit.sha)
  );
  const seen = new Set<string>();
  const out: DeletedDocument[] = [];
  commits.forEach((commit, index) => {
    for (const file of details[index]!.files) {
      const match = DOCUMENT_FILE.exec(file.path);
      if (!match || file.status !== 'removed' || present.has(file.path)) continue;
      if (seen.has(match[1]!) || !KNOWLEDGE_ID_PATTERN.test(match[1]!)) continue;
      seen.add(match[1]!);
      out.push({ id: match[1]!, commitSha: commit.sha, date: commit.date, author: commit.author });
    }
  });
  return out;
}

/** The file now and its history, for an editor page. */
export async function openKnowledgeFile(config: RepoConfig, path: string) {
  const [file, history] = await Promise.all([getFile(config, path), listCommits(config, path)]);
  return { file, history };
}

/** The file as it was at `ref`; null when it did not exist there (the commit that deleted it). */
export const knowledgeFileAt = (config: RepoConfig, path: string, ref: string) =>
  /^[0-9a-f]{40}$/.test(ref) ? getFile(config, path, ref) : Promise.resolve(null);

export type KnowledgeVerb = 'create' | 'update' | 'delete' | 'restore';

/**
 * One commit for one moderator's change: `text` null deletes. Refused unless the moderator holds the
 * kind's grant; audited with the path and the commit.
 */
export async function commitKnowledgeFile(
  config: RepoConfig,
  {
    grants,
    moderator,
    kind,
    id,
    host,
    text,
    openedSha,
    verb,
  }: {
    grants: PermissionSet;
    moderator: { id: number; username: string | null };
    kind: KnowledgeFileKind;
    id: string;
    host?: string;
    text: string | null;
    openedSha: string | null;
    verb: KnowledgeVerb;
  }
): Promise<WriteResult & { path?: string }> {
  const file = resolveKnowledgeFile(grants, kind, id, host);
  if (!file.ok) return file;
  const name = host ? `${id}/${host}` : id;
  const result = await writeFile(config, {
    path: file.path,
    text,
    openedSha,
    message: `civbot: ${verb} ${name} (by ${moderator.username ?? `#${moderator.id}`})`,
  });
  if (result.ok)
    await recordModActivity({
      userId: moderator.id,
      entityType: 'CivBotKnowledge',
      entityId: null,
      activity: `civbot.knowledge.${verb} ${JSON.stringify({
        path: file.path,
        commit: result.commitSha,
      })}`,
    });
  return { ...result, path: file.path };
}
