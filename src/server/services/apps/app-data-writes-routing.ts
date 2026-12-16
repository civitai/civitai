/**
 * The App Storage writes cutover, site side: whether an app's frame is told to send its document
 * store to the app-data service (`apps/app-data-go`), as `BLOCK_INIT.appData: { url, slug }`.
 *
 * The decision is made HERE, server-side, at the block token mint (`/api/v1/block-tokens`), and
 * travels to the run host in the mint's answer; the host forwards it and decides nothing about the
 * flag (`blockInitAppData` in `blockInitFragmentGate.ts`). The `appData` key is present only when
 * every one of these holds, and ABSENT otherwise:
 *  - the mint is a PRODUCTION page run: the page path (entity `none`) of an approved app, not a
 *    dev-tunnel preview. A dev-tunnel preview of an APPROVED app takes the same mint path as a
 *    production run and DOES reach this, marked only by the request's `devTunnel: true`, so the
 *    explicit `devTunnel` check below is what excludes it. The other dev-tunnel tokens (an
 *    ephemeral or owned non-approved app), the private-run token and the review-preview token come
 *    from other mint branches or endpoints, which never call this;
 *  - the token is a block token (an OAuth token is not served by the service);
 *  - `APP_DATA_SERVICE_PUBLIC_URL` is set to a plain https URL;
 *  - the app's blockId is a slug the service accepts;
 *  - the app's approved manifest declares NO `readHook` on any collection
 *    (`manifestDeclaresReadHook`): only the site's REST read runs a read hook, so an app with one
 *    stays on the site's path for every read. The service would refuse or redirect each read of a
 *    read-hooked collection anyway (the adapter ends its streams `read_hooked`); this keeps the SDK
 *    from being pointed there at all;
 *  - the app's approved manifest declares no `keyedBy: "author"` collection: the service does not
 *    serve author keys yet (it refuses them `not_viewer_keyed`), so such an app stays on the site;
 *  - the `app-data-writes-via-service` flag is on for the app (entity = the app block id);
 *  - no collection the app IMPORTS (`storage.imports`) is read-hooked in its source: the approved
 *    manifest of each imported source app, by blockId, declares no `readHook` on an imported
 *    collection. Through an import the hook is the SOURCE's, and the service answers every keyed
 *    or shared read of such a collection `503 read_hooked`. Likewise no imported collection is
 *    `keyedBy: "author"` in its source. Fails closed: a lookup that fails, or
 *    an import entry whose collection list is not a list (any `readHook` of that source counts),
 *    leaves the key absent. A source with no row is skipped: its reads are refused on either path.
 *
 * Each condition is read at mint time: a `readHook` approved after the mint (on the app or a source)
 * still reaches the service until the next mint, where the service's own refusals are the backstop.
 * The flag is read before the import lookup, so only an app the flag is on for costs a database
 * read; no other condition costs a flag evaluation.
 */
import { env } from '~/env/server';
import { isPlainHttpsUrl } from '~/env/plain-https-url';
import {
  manifestDeclaresAuthorKeyed,
  manifestDeclaresImportedCollections,
  manifestDeclaresReadHook,
} from '~/shared/constants/block-storage.constants';

/** `FLIPT_FEATURE_FLAGS.APP_DATA_WRITES_VIA_SERVICE`, spelled here so this module (imported by the
 *  token mint) loads the Flipt client only when it first reads the flag. */
export const APP_DATA_WRITES_VIA_SERVICE_FLAG = 'app-data-writes-via-service';

/** `BLOCK_INIT.appData`: the app-data service's base URL and the app's blockId. */
export type AppDataInit = { url: string; slug: string };

/** The service's slug grammar (an app's blockId), as the SDK checks it. */
export const APP_DATA_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

export type AppDataInitInput = {
  /** The mint path: `none` is a full-page app, `model` a model-page slot. */
  entityType: 'model' | 'none';
  /** The request asked for a dev-tunnel token. */
  devTunnel: boolean;
  /** The kind of token this mint answers with. */
  tokenKind: 'block' | 'oauth';
  /** The app block id (`apb_…`): the flag's entity. */
  appBlockId: string;
  /** The app's blockId: the slug the service names it by. */
  blockId: string;
  /** The app's APPROVED manifest (`AppBlock.manifest`), read for a declared `readHook`. */
  manifest: unknown;
};

export type AppDataInitDeps = {
  /** `APP_DATA_SERVICE_PUBLIC_URL`, as the env parsed it. */
  url: () => string | undefined;
  /** The `app-data-writes-via-service` flag for one app. Never throws. */
  enabled: (appBlockId: string, blockId: string) => Promise<boolean>;
  /**
   * The approved manifests (`AppBlock.manifest`) of the apps with these blockIds, keyed by
   * blockId; a blockId with no row is absent from the map. May throw (read as: not routed).
   */
  sourceManifests: (blockIds: readonly string[]) => Promise<ReadonlyMap<string, unknown>>;
};

/**
 * Whether any collection `manifest` imports is read-hooked or author-keyed in its source's
 * approved manifest (the service serves neither). Throws when the lookup does.
 */
async function importsNeedTheSite(
  manifest: unknown,
  sourceManifests: AppDataInitDeps['sourceManifests']
): Promise<boolean> {
  const imports = manifestDeclaresImportedCollections(manifest);
  if (imports.length === 0) return false;
  const sources = await sourceManifests([...new Set(imports.map((i) => i.from))]);
  const needsSite = (source: unknown, c?: string) =>
    manifestDeclaresReadHook(source, c) || manifestDeclaresAuthorKeyed(source, c);
  return imports.some(({ from, collections }) => {
    if (!sources.has(from)) return false;
    const source = sources.get(from);
    return collections === null ? needsSite(source) : collections.some((c) => needsSite(source, c));
  });
}

/**
 * The `appData` fragment of a mint's answer: `{ appData: { url, slug } }` when every condition in
 * this file's header holds, `{}` otherwise.
 */
export async function resolveAppDataInit(
  input: AppDataInitInput,
  deps: AppDataInitDeps = defaultDeps
): Promise<{ appData?: AppDataInit }> {
  if (input.entityType !== 'none' || input.devTunnel || input.tokenKind !== 'block') return {};
  const url = deps.url();
  if (url === undefined || !isPlainHttpsUrl(url)) return {};
  if (!APP_DATA_SLUG.test(input.blockId)) return {};
  if (manifestDeclaresReadHook(input.manifest)) return {};
  if (manifestDeclaresAuthorKeyed(input.manifest)) return {};
  if (!(await deps.enabled(input.appBlockId, input.blockId))) return {};
  try {
    if (await importsNeedTheSite(input.manifest, deps.sourceManifests)) return {};
  } catch {
    return {};
  }
  return { appData: { url, slug: input.blockId } };
}

export type FlagReaders = {
  override: (flag: string) => string | undefined;
  read: (flag: string, entityId: string, context: Record<string, string>) => Promise<boolean>;
};

/**
 * The flag, FAIL-CLOSED and SILENT: a local override wins; otherwise `getFliptBoolean`, which
 * answers `false` for a missing key, an evaluation error or no client, without logging. Anything
 * that still throws reads as off.
 */
export async function isAppDataWritesViaServiceOn(
  appBlockId: string,
  blockId: string,
  readers?: FlagReaders
): Promise<boolean> {
  const flag = APP_DATA_WRITES_VIA_SERVICE_FLAG;
  try {
    const r = readers ?? (await fliptReaders());
    const override = r.override(flag);
    if (override !== undefined) return override === 'on';
    return (await r.read(flag, appBlockId, { blockId })) === true;
  } catch {
    return false;
  }
}

async function fliptReaders(): Promise<FlagReaders> {
  const { getFliptBoolean, getFliptLocalOverride } = await import('~/server/flipt/client');
  return { override: getFliptLocalOverride, read: getFliptBoolean };
}

async function approvedSourceManifests(
  blockIds: readonly string[]
): Promise<ReadonlyMap<string, unknown>> {
  const { dbRead } = await import('~/server/db/client');
  const rows = await dbRead.appBlock.findMany({
    where: { blockId: { in: [...blockIds] } },
    select: { blockId: true, manifest: true },
  });
  return new Map<string, unknown>(rows.map((r) => [r.blockId, r.manifest] as const));
}

const defaultDeps: AppDataInitDeps = {
  url: () => env.APP_DATA_SERVICE_PUBLIC_URL,
  enabled: (appBlockId, blockId) => isAppDataWritesViaServiceOn(appBlockId, blockId),
  sourceManifests: approvedSourceManifests,
};
