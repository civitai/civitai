import semver from 'semver';
import { CIVITAI_SDK } from '@civitai/app-assistant/sdk-floor';
import {
  APP_STORAGE_ALL_FEATURES_ON,
  parseManifestStorage,
} from '~/shared/constants/block-storage.constants';
import { withTimeoutFallback } from '~/server/utils/timeout-helpers';
import {
  lockedSdkVersions,
  SDK_FLOOR_TIMEOUT_MS,
  upgradeCommand,
  type LockfileKind,
} from './sdk-floor';

/**
 * THE STORAGE SDK FLOOR: a HARD refusal, unlike the platform floor in `sdk-floor.ts` (an advisory
 * plus the CLI's `--allow-outdated-sdk`, which never binds the server).
 *
 * Document replies carry no `counters`, `marks` or `viewer` (`PresentedDoc` in
 * `doc-store-api.ts`). `@civitai/sdk` 0.14 through 0.32 refuses such a reply (its `toDocument`
 * throws "malformed"), so an app that declares `storage` and installs one of those releases
 * cannot read a single document. Such a bundle is refused at submit, whatever `sdkFloorOverride`
 * says, and again at approve (a request queued before this rule, or through the git-push path,
 * which never runs the submit check).
 *
 * Its own minimum, NOT `CIVITAI_SDK_FLOOR`: that one follows each SDK minor release, and raising
 * it must not start refusing storage apps whose parser is fine.
 *
 * A bundle whose installed `@civitai/sdk` cannot be read is NOT refused: no lockfile, a lockfile
 * that does not name the package (an app with its own storage client, or one that loads the SDK
 * from a CDN), an unparseable or ambiguous lockfile, or a parse past `SDK_FLOOR_TIMEOUT_MS`. Only
 * the app's own document reads are at stake, the review preview already serves replies without
 * the fields, and refusing every app with no readable SDK would refuse the apps that never use
 * the SDK's storage client.
 */
export const STORAGE_SDK_MINIMUM = '0.33.0';

/** Whether the manifest has a `storage` key at all (a declaration with errors included). */
export function declaresStorage(manifest: unknown): boolean {
  return parseManifestStorage(manifest, APP_STORAGE_ALL_FEATURES_ON).declared;
}

/** The refusal message for a storage app whose `lockfile` installs `installed`. */
export function storageSdkRefusalMessage(installed: string, lockfile: LockfileKind): string {
  const upgrade = upgradeCommand(lockfile, CIVITAI_SDK);
  return (
    `This app declares storage and its ${lockfile} installs ${CIVITAI_SDK} ${installed}. ` +
    `Upgrade to ${CIVITAI_SDK} ${STORAGE_SDK_MINIMUM} or later (${upgrade}) and resubmit: ` +
    'App Storage document replies no longer carry the legacy counters, marks and viewer ' +
    `fields, and ${CIVITAI_SDK} older than ${STORAGE_SDK_MINIMUM} refuses every document ` +
    'without them. --allow-outdated-sdk does not apply to apps that declare storage.'
  );
}

/** Thrown at submit or approve; a plain `Error` to every route, so its message is the answer. */
export class StorageSdkFloorRefusal extends Error {
  constructor(readonly installed: string, readonly lockfile: LockfileKind) {
    super(storageSdkRefusalMessage(installed, lockfile));
    this.name = 'StorageSdkFloorRefusal';
  }
}

/**
 * Refuses a bundle whose manifest declares `storage` and whose lockfile installs `@civitai/sdk`
 * below `STORAGE_SDK_MINIMUM`. Reads nothing for an app without storage. A version it cannot
 * read passes (see the module comment). `read` is called only for a storage app; a failed read
 * propagates (approve cannot ship a bundle it cannot read anyway), and only the lockfile parse is
 * bounded by `timeoutMs`.
 */
export async function assertStorageSdkFloor(
  manifest: unknown,
  read: () => Promise<Buffer>,
  { timeoutMs = SDK_FLOOR_TIMEOUT_MS }: { timeoutMs?: number } = {}
): Promise<void> {
  if (!declaresStorage(manifest)) return;
  const buildCommand =
    manifest && typeof manifest === 'object'
      ? (manifest as { buildCommand?: unknown }).buildCommand
      : undefined;
  const bundle = await read();
  const locked = await withTimeoutFallback<Awaited<ReturnType<typeof lockedSdkVersions>> | null>(
    lockedSdkVersions(bundle, buildCommand, [{ name: CIVITAI_SDK, minimum: STORAGE_SDK_MINIMUM }]),
    timeoutMs,
    null
  ).catch(() => null);
  const installed = locked?.versions.get(CIVITAI_SDK);
  if (!locked || !installed || !semver.valid(installed)) return;
  if (semver.lt(installed, STORAGE_SDK_MINIMUM)) {
    throw new StorageSdkFloorRefusal(installed, locked.lockfile);
  }
}
