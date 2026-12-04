import { cliLeavesOut, isPlatformOwnedPath } from '~/shared/utils/app-bundle-paths';
import { forkSeedExclusionReason } from '~/shared/utils/fork-seed-exclusions';

/**
 * "WORK ON THIS APP" — whether a workspace copy of an app still holds a given version's source.
 *
 * One pure function, run on both sides: the server over a version's bytes (the work seed's
 * source), the App Assistant page over the workspace's export. Equal fingerprints mean the same
 * source files with the same contents; anything either side is known to leave out never counts:
 *   - what the seed and the sandbox export leave out (secrets such as `.env*`, keys and
 *     credential files, git metadata, dependencies, top-level build output:
 *     {@link forkSeedExclusionReason});
 *   - what a submit leaves out (`scratch/`, `*.zip`: {@link cliLeavesOut});
 *   - the build files the platform owns (`Dockerfile`, `nginx.conf`: {@link isPlatformOwnedPath}),
 *     which an approved build's repo never holds;
 *   - in `block.manifest.json`, the platform-owned `iframe.src` (the seed removes it; an `iframe`
 *     left empty counts as none), and its key order and whitespace (the manifest is compared
 *     parsed).
 * A one-byte change to any other file changes it.
 */

const MANIFEST_PATH = 'block.manifest.json';

/**
 * Remove the platform-owned `iframe.src` from a manifest, in place. The server stamps it on
 * submit, and `civitai app validate` refuses an authored one. Only `src` goes; the rest of
 * `iframe` (heights, resizable, sandbox) is the author's to keep.
 */
export function deleteIframeSrc(manifest: Record<string, unknown>): void {
  const iframe = manifest.iframe;
  if (iframe && typeof iframe === 'object' && !Array.isArray(iframe)) {
    delete (iframe as Record<string, unknown>).src;
  }
}

/** A manifest's JSON with every object's keys sorted (array order kept), for comparing. */
export function stableManifestJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableManifestJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.keys(value as Record<string, unknown>)
      .sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map(
        (key) =>
          `${JSON.stringify(key)}:${stableManifestJson((value as Record<string, unknown>)[key])}`
      );
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Whether `path` (relative to the app's root) counts toward the fingerprint. */
export function countsTowardFingerprint(path: string): boolean {
  return !cliLeavesOut(path) && !forkSeedExclusionReason(path) && !isPlatformOwnedPath(path);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * A digest of every file given, path and bytes, leaving none of them out (unlike the
 * fingerprint): two equal digests mean the given files had the same paths and contents.
 */
export async function allFilesDigest(
  files: ReadonlyArray<{ path: string; content: Uint8Array }>
): Promise<string> {
  const lines: string[] = [];
  for (const file of files) lines.push(`${file.path}\u0000${await sha256Hex(file.content)}`);
  lines.sort();
  return sha256Hex(new TextEncoder().encode(lines.join('\n')));
}

/**
 * The source fingerprint of an app's files (paths relative to the app's root). See the module
 * header for what it leaves out.
 */
export async function sourceFingerprint(
  files: ReadonlyArray<{ path: string; content: Uint8Array }>
): Promise<string> {
  const lines: string[] = [];
  for (const file of files) {
    const path = file.path.replace(/^\/+/, '');
    if (!path || path.endsWith('/') || !countsTowardFingerprint(path)) continue;
    let content = file.content;
    if (path === MANIFEST_PATH) {
      try {
        const parsed = JSON.parse(new TextDecoder().decode(content)) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const manifest = parsed as Record<string, unknown>;
          deleteIframeSrc(manifest);
          // An `iframe` left holding nothing is the same as none.
          const iframe = manifest.iframe;
          if (
            iframe &&
            typeof iframe === 'object' &&
            !Array.isArray(iframe) &&
            !Object.keys(iframe).length
          )
            delete manifest.iframe;
          content = new TextEncoder().encode(stableManifestJson(parsed));
        }
      } catch {
        // Not JSON: compared as bytes.
      }
    }
    lines.push(`${path}\u0000${await sha256Hex(content)}`);
  }
  lines.sort();
  return sha256Hex(new TextEncoder().encode(lines.join('\n')));
}
