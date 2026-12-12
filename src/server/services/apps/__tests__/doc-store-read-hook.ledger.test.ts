import { readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';
import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * 🔴 THE READ LEDGER for App Storage read hooks.
 *
 * A read hook only shapes what a viewer is served if every read of a document that reaches a
 * viewer either runs it or refuses a read-hooked collection. This test finds EVERY reference to a
 * document-store READ method in production code (`src/server`, `src/pages/api`) by the TYPE
 * CHECKER, not by spelling: a reference counts when the property it names is declared by one of
 * the store's facet types (`DocStore`, `DocStoreFeed`, …, `doc-store.ts`), whatever the receiver
 * is called, through a `Pick<>`, an element access (`s['get']`) or a destructuring
 * (`const { get } = s`). The set of sites is pinned exactly, each with what it is (`SITES`):
 *
 *   - `viewerRead`: the storage route's three reads (`doc-store-api.ts`), each handed to
 *     `viewerRead` (→ `applyReadHook`) before it is presented (pinned below);
 *   - `writeBefore`: the permission hook's `readBefore` (`doc-store-hook.ts`): a write hook decides
 *     on the STORED body, never what a read hook would serve;
 *   - `readHookedEnd`: the registry adapter's stream sources (`doc-source.ts`,
 *     `private-feed.live.ts`), each refused by a `manifestDeclaresReadHook` check that runs in its
 *     feed's `advance` on every poll, before any of these reads: the private, import, level and
 *     per-viewer feeds end a read-hooked collection's stream `read_hooked`, and the registry
 *     export (the shared doc feed) resolves no read-hooked collection (named per site below);
 *   - `notViewer`: moderator views, the rater, the export of a user's own records, the purge dump
 *     and the shared-key lookup: none serves a block's viewer (`doc-store-read-hook.ts`, WHAT IT
 *     DOES NOT RUN ON).
 *
 * A new site (a second route reading documents, a new feed, a refactor that inlines or moves one)
 * fails here until it is classified, and so does a site that disappears. A new METHOD on any facet
 * fails `FACET_METHODS` until it is classified read or not.
 *
 * The program is built with `noResolve`: only the scanned files are loaded, so a receiver whose
 * type comes from outside them (a package, `src/shared`) is unresolved. Every facet type and every
 * getter of one lives in `src/server`, which is scanned.
 */

const REPO = path.resolve(__dirname, '../../../../..');
const DOC_STORE = path.join(REPO, 'src/server/services/apps/doc-store.ts');
const SCANNED = ['src/server', 'src/pages/api'];

function productionFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === 'node_modules' || name === '__tests__') continue;
      productionFiles(full, out);
    } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) && !name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}
const rel = (f: string) => path.relative(REPO, f).split(path.sep).join('/');

/**
 * Every method of every facet, split into the ones that READ documents (serve their data, or tell
 * whether a key exists) and the rest. A facet's method set is compared to its TYPE's properties,
 * so a method added to a facet fails until it lands in one list or the other.
 */
const FACET_METHODS: Record<string, { read: string[]; other: string[] }> = {
  DocStore: {
    read: ['get', 'getMany', 'list'],
    other: [
      'create',
      'delete',
      'isUsable',
      'limits',
      'put',
      'putIfUnchanged',
      'report',
      'usage',
      'viewerLimits',
    ],
  },
  DocStoreModeration: {
    read: ['get', 'listByApp', 'listClosed', 'listReported'],
    other: ['delete', 'dismissReports', 'release', 'setHidden'],
  },
  DocStoreRater: {
    read: ['getForRating', 'listUnrated'],
    other: ['applyRating', 'assignRatingId', 'findByRatingId', 'ready'],
  },
  DocStoreMaintenance: {
    read: ['purgeDump'],
    other: [
      'expireMaintDumps',
      'hasUnstampedDocuments',
      'listMaintRuns',
      'listReviewAppIds',
      'migrateDocuments',
      'purgeApp',
      'purgeReview',
      'stampUnstampedDocuments',
      'wipeAccount',
    ],
  },
  DocStoreLookup: { read: ['findSharedByKey'], other: [] },
  DocStoreFeed: {
    read: ['feedChanges', 'feedDocuments', 'feedWitness', 'levelChanges', 'levelDocuments'],
    other: ['feedHead'],
  },
  DocStorePrivateFeed: {
    read: ['privateDocuments', 'privateVersions', 'viewerDocuments', 'viewerVersions'],
    other: ['privateHead'],
  },
  DocStoreViewerData: {
    read: ['viewerRecords'],
    other: ['emptyViewerData', 'limits', 'listViewerUsage', 'viewerHoldings'],
  },
};

type Kind = 'viewerRead' | 'writeBefore' | 'readHookedEnd' | 'notViewer';

const API = 'src/server/services/apps/doc-store-api.ts';
const HOOK = 'src/server/services/apps/doc-store-hook.ts';
const DOC_SOURCE = 'src/server/registry-adapter/doc-source.ts';
const PRIVATE_FEED = 'src/server/registry-adapter/private-feed.live.ts';

/**
 * Every document-store read site: `<file> <enclosing function> <Facet>.<method>` → how many
 * references it holds, and what it is.
 */
const SITES: Record<string, { n: number; kind: Kind }> = {
  // The storage route: each read goes through the read hook.
  [`${API} run DocStore.get`]: { n: 1, kind: 'viewerRead' },
  [`${API} run DocStore.getMany`]: { n: 1, kind: 'viewerRead' },
  [`${API} run DocStore.list`]: { n: 1, kind: 'viewerRead' },
  // The permission hook's `before`: the stored body.
  [`${HOOK} readBefore DocStore.get`]: { n: 2, kind: 'writeBefore' },
  // Registry adapter streams.
  // Shared doc feed (the registry export: `resolvers.exported`): refused by the export guard
  // (`doc-streams.ts` export resolver: `manifestDeclaresReadHook` → null, so `doc-feed.ts`
  // `advance` reads nothing).
  [`${DOC_SOURCE} docStoreDocSource.changes DocStoreFeed.feedChanges`]: {
    n: 2,
    kind: 'readHookedEnd',
  },
  [`${DOC_SOURCE} docStoreDocSource.documents DocStoreFeed.feedDocuments`]: {
    n: 2,
    kind: 'readHookedEnd',
  },
  [`${DOC_SOURCE} docStoreDocSource.witness DocStoreFeed.feedWitness`]: {
    n: 1,
    kind: 'readHookedEnd',
  },
  // Level streams: ends `read_hooked` (`level-feed.ts` `advance`, `s.readHooked`, set by
  // `resolveSharedLevelFromCatalog` from `manifestDeclaresReadHook`).
  [`${DOC_SOURCE} docStoreLevelSource.changes DocStoreFeed.levelChanges`]: {
    n: 1,
    kind: 'readHookedEnd',
  },
  [`${DOC_SOURCE} docStoreLevelSource.documents DocStoreFeed.levelDocuments`]: {
    n: 1,
    kind: 'readHookedEnd',
  },
  [`${DOC_SOURCE} docStoreLevelSource.witness DocStoreFeed.feedWitness`]: {
    n: 1,
    kind: 'readHookedEnd',
  },
  // Private and import streams: ends `read_hooked` (`private-feed.ts` `advance`,
  // `manifestDeclaresReadHook(decision.source.manifest, …)`).
  [`${PRIVATE_FEED} livePrivateDocSource.documents DocStorePrivateFeed.privateDocuments`]: {
    n: 1,
    kind: 'readHookedEnd',
  },
  [`${PRIVATE_FEED} livePrivateDocSource.versions DocStorePrivateFeed.privateVersions`]: {
    n: 1,
    kind: 'readHookedEnd',
  },
  // Per-viewer streams: ends `read_hooked` (`viewer-feed.ts` `advance`,
  // `manifestDeclaresReadHook(decision.source.manifest, …)`).
  [`${PRIVATE_FEED} liveViewerDocSource.documents DocStorePrivateFeed.viewerDocuments`]: {
    n: 1,
    kind: 'readHookedEnd',
  },
  [`${PRIVATE_FEED} liveViewerDocSource.versions DocStorePrivateFeed.viewerVersions`]: {
    n: 1,
    kind: 'readHookedEnd',
  },
  // Never a block viewer's read.
  [`src/server/services/apps/doc-store-moderation.service.ts listReportedDocs DocStoreModeration.listReported`]:
    { n: 1, kind: 'notViewer' },
  // The per-app browse ("Moderate this app") and the bulk hide's listing of one author's docs.
  [`src/server/services/apps/doc-store-moderation.service.ts listAppStorageDocs DocStoreModeration.listByApp`]:
    { n: 1, kind: 'notViewer' },
  [`src/server/services/apps/doc-store-moderation.service.ts bulkHideByAuthor DocStoreModeration.listByApp`]:
    { n: 1, kind: 'notViewer' },
  [`src/server/services/apps/doc-store-moderation.service.ts readDoc DocStoreModeration.get`]: {
    n: 1,
    kind: 'notViewer',
  },
  [`src/server/services/apps/doc-store-moderation.service.ts listClosedDocKeys DocStoreModeration.listClosed`]:
    { n: 1, kind: 'notViewer' },
  [`src/server/services/apps/doc-rater-subject.ts loadAppDocSubjects DocStoreRater.getForRating`]: {
    n: 1,
    kind: 'notViewer',
  },
  [`src/server/services/apps/doc-rater.service.ts applyAppDocTextScan DocStoreRater.getForRating`]:
    { n: 1, kind: 'notViewer' },
  [`src/server/services/apps/doc-rater.service.ts countUnratedDocs DocStoreRater.listUnrated`]: {
    n: 1,
    kind: 'notViewer',
  },
  [`src/server/services/apps/doc-rater.service.ts rateUnratedDocs DocStoreRater.listUnrated`]: {
    n: 1,
    kind: 'notViewer',
  },
  [`src/server/services/apps/doc-store-viewer-usage.service.ts exportMyAppRecords DocStoreViewerData.viewerRecords`]:
    { n: 1, kind: 'notViewer' },
  [`src/server/services/apps/storage-mark-migration.service.ts storagePurgeDump DocStoreMaintenance.purgeDump`]:
    { n: 1, kind: 'notViewer' },
  [`src/server/services/apps/shared-item-key.ts findInDocStore DocStoreLookup.findSharedByKey`]: {
    n: 2,
    kind: 'notViewer',
  },
};

// ---------------------------------------------------------------------------
// The scan
// ---------------------------------------------------------------------------

/**
 * A file the scan loads besides the real ones, as its POSITIVE CONTROL: it reads the viewer store
 * through handles no spelling-based scan would see (another variable name, an element access, a
 * destructuring, a `Pick<>` parameter, a feed). Never on disk.
 */
const PROBE = path.join(REPO, 'src/server/services/apps/__read_ledger_probe__.ts');
const PROBE_SOURCE = `
import type { DocStore } from '~/server/services/apps/doc-store';
import { getDocStore } from '~/server/services/apps/doc-store.instance';
import { getDocStoreFeed } from '~/server/services/apps/doc-store-feed.instance';
export async function probeAlias() { const docs = getDocStore(); return docs.get(null as never, null as never, 'k'); }
export async function probeElement() { return getDocStore()['getMany'](null as never, null as never, []); }
export async function probeDestructure() { const { list } = getDocStore(); return list; }
export async function probePick(s: Pick<DocStore, 'list'>) { return s.list(null as never, null as never, {}); }
export async function probeFeed() { return getDocStoreFeed().levelDocuments('a', 'c', 'none', '', 0, 1); }
export function probeNotARead() { const m = new Map<string, number>(); return [m.get('x'), getDocStore().usage]; }
`;

type Hit = { site: string; file: string; pos: number };
let FACET_PROPS: Record<string, string[]>;
let hits: Hit[];
let probeHits: string[];

function owner(node: ts.Node): string {
  const parts: string[] = [];
  for (let p = node.parent; p; p = p.parent) {
    if (
      (ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p) || ts.isClassDeclaration(p)) &&
      p.name
    ) {
      parts.unshift(p.name.getText());
    } else if (ts.isArrowFunction(p) || ts.isFunctionExpression(p)) {
      const q = p.parent;
      if (
        q &&
        (ts.isVariableDeclaration(q) || ts.isPropertyAssignment(q)) &&
        ts.isIdentifier(q.name)
      )
        parts.unshift(q.name.text);
    }
  }
  return parts.join('.') || '<module>';
}

beforeAll(() => {
  const roots = SCANNED.flatMap((d) => productionFiles(path.join(REPO, d)));
  const config = ts.getParsedCommandLineOfConfigFile(
    path.join(REPO, 'tsconfig.json'),
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: () => undefined,
    }
  );
  if (!config) throw new Error('tsconfig.json did not parse');
  const options: ts.CompilerOptions = {
    ...config.options,
    incremental: false,
    noEmit: true,
    skipLibCheck: true,
    types: [],
    // Only the scanned files: imports between them resolve, nothing else is loaded.
    noResolve: true,
  };
  const host = ts.createCompilerHost(options, true);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, lang, ...rest) =>
    path.resolve(fileName) === PROBE
      ? ts.createSourceFile(fileName, PROBE_SOURCE, lang, true)
      : getSourceFile(fileName, lang, ...rest);
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (f) => path.resolve(f) === PROBE || fileExists(f);
  const program = ts.createProgram({ rootNames: [...roots, PROBE], options, host });
  const checker = program.getTypeChecker();

  // The facets, from their exported types.
  const storeFile = program.getSourceFile(DOC_STORE);
  if (!storeFile) throw new Error('doc-store.ts is not in the program');
  const moduleSymbol = checker.getSymbolAtLocation(storeFile);
  if (!moduleSymbol) throw new Error('doc-store.ts has no module symbol');
  const exported = new Map(checker.getExportsOfModule(moduleSymbol).map((s) => [s.name, s]));
  FACET_PROPS = {};
  const methodOf = new Map<ts.Node, string[]>(); // a facet property's declaration → `Facet.method`
  const readNames = new Set<string>();
  for (const facet of Object.keys(FACET_METHODS)) {
    const symbol = exported.get(facet);
    if (!symbol) throw new Error(`doc-store.ts exports no ${facet}`);
    const props = checker.getDeclaredTypeOfSymbol(symbol).getProperties();
    FACET_PROPS[facet] = props.map((p) => p.name).sort();
    for (const p of props) {
      if (!FACET_METHODS[facet].read.includes(p.name)) continue;
      readNames.add(p.name);
      for (const d of p.declarations ?? []) {
        methodOf.set(d, [...(methodOf.get(d) ?? []), `${facet}.${p.name}`]);
      }
    }
  }
  const readsOf = (symbol: ts.Symbol | undefined): string[] => [
    ...new Set((symbol?.declarations ?? []).flatMap((d) => methodOf.get(d) ?? [])),
  ];

  hits = [];
  probeHits = [];
  const scanned = new Set([...roots, PROBE]);
  for (const sf of program.getSourceFiles()) {
    if (!scanned.has(path.resolve(sf.fileName))) continue;
    const file = rel(sf.fileName);
    const record = (node: ts.Node, symbol: ts.Symbol | undefined) => {
      for (const m of readsOf(symbol)) {
        const site = `${file} ${owner(node)} ${m}`;
        if (path.resolve(sf.fileName) === PROBE) probeHits.push(`${owner(node)} ${m}`);
        else hits.push({ site, file, pos: node.getStart(sf) });
      }
    };
    const visit = (node: ts.Node): void => {
      // `x.get` (called or not: a method passed as a value reads too).
      if (ts.isPropertyAccessExpression(node) && readNames.has(node.name.text)) {
        record(node, checker.getSymbolAtLocation(node.name));
      }
      // `x['get']`.
      if (
        ts.isElementAccessExpression(node) &&
        ts.isStringLiteralLike(node.argumentExpression) &&
        readNames.has(node.argumentExpression.text)
      ) {
        record(node, checker.getSymbolAtLocation(node.argumentExpression));
      }
      // `const { get } = x` / `const { get: g } = x`.
      if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
        const key = (node.propertyName ?? node.name).getText(sf);
        if (readNames.has(key)) {
          record(node, checker.getTypeAtLocation(node.parent).getProperty(key));
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
}, 180_000);

describe('every document-store read is classified', () => {
  it('every facet method is classified read or not (the facet types’ own properties)', () => {
    const declared = Object.fromEntries(
      Object.entries(FACET_METHODS).map(([f, m]) => [f, [...m.read, ...m.other].sort()])
    );
    expect(FACET_PROPS).toEqual(declared);
  });

  it('the scan sees a read through any handle, and nothing else (positive and negative control)', () => {
    expect(probeHits.sort()).toEqual(
      [
        'probeAlias DocStore.get',
        'probeElement DocStore.getMany',
        'probeDestructure DocStore.list',
        'probePick DocStore.list',
        'probeFeed DocStoreFeed.levelDocuments',
      ].sort()
    );
  });

  it('🔴 the set of read sites is exactly the ledger', () => {
    const seen: Record<string, number> = {};
    for (const h of hits) seen[h.site] = (seen[h.site] ?? 0) + 1;
    const expected = Object.fromEntries(Object.entries(SITES).map(([s, { n }]) => [s, n]));
    expect(seen).toEqual(expected);
  });

  it('🔴 each of the route’s three reads goes through the read hook before it is presented', () => {
    const text = readFileSync(path.join(REPO, API), 'utf8');
    const reads = hits.filter((h) => SITES[h.site]?.kind === 'viewerRead');
    expect(reads.map((h) => h.file)).toEqual([API, API, API]);
    for (const c of reads) {
      // The case the read sits in, up to the next `case`.
      const rest = text.slice(c.pos);
      const end = rest.search(/\n {4}case '/);
      const block = end === -1 ? rest : rest.slice(0, end);
      expect(block, c.site).toMatch(/\bviewerRead\(/);
      expect(block.indexOf('viewerRead('), c.site).toBeLessThan(block.indexOf('presentDoc'));
    }
    expect(text).toMatch(/const viewerRead = [\s\S]{0,120}\bapplyReadHook\(/);
  });

  it('the write gate never runs a read hook, and only the route imports it', () => {
    const importers = SCANNED.flatMap((d) => productionFiles(path.join(REPO, d)))
      .filter((f) => /\bapplyReadHook\b/.test(readFileSync(f, 'utf8')))
      .map(rel)
      .sort();
    expect(importers).toEqual([API, 'src/server/services/apps/doc-store-read-hook.ts']);
  });
});
