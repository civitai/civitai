import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The by-id image readers treat `userId` as the image's owner: it opens private, unpublished and
 * blocked images. A scoped API key or an app token must read as no one, so a caller passes
 * `ownerOrModeratorViewer(ctx)?.id` (or `credentialViews(ctx).asOwner`), never the request's user id
 * straight off the context.
 */
const READERS = [
  'imageVisibilityConditions',
  'assertImageVisibleToViewer',
  'assertImagesVisibleToViewer',
  'getImageIdsVisibleToViewer',
  'getImageDetail',
  'getImage',
  'getVotableTags',
  'getJudgeCommentForImage',
  'entityImageVisibilityConditions',
  'getImagesByEntity',
  'getBountyImages',
  'getImagesForBounties',
  'getImageContestCollectionDetails',
  'getBountyEntryFilteredFiles',
];

const RAW_VIEWER = /\b(userId|viewer):\s*((ctx|caller|viewer)\.user\??(\.id)?|user\??\.id)\b/;

/** The argument text of every call to `name` in `source`, by bracket matching. */
function callArgs(source: string, name: string): string[] {
  const found: string[] = [];
  const call = new RegExp(`\\b${name}\\(`, 'g');
  for (const match of source.matchAll(call)) {
    let depth = 0;
    const start = match.index + match[0].length - 1;
    for (let i = start; i < source.length; i++) {
      if (source[i] === '(') depth++;
      else if (source[i] === ')' && --depth === 0) {
        found.push(source.slice(start, i + 1));
        break;
      }
    }
  }
  return found;
}

function offenders(): string[] {
  const files = execFileSync(
    'git',
    ['grep', '--untracked', '-lE', `\\b(${READERS.join('|')})\\(`, '--', 'src'],
    { encoding: 'utf8' }
  )
    .split('\n')
    .filter((file) => file && !/(\.test\.|__tests__\/)/.test(file));
  const out: string[] = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const name of READERS)
      for (const args of callArgs(source, name))
        if (RAW_VIEWER.test(args)) out.push(`${file}: ${name}(${args.match(RAW_VIEWER)?.[0]})`);
  }
  return out;
}

describe('image visibility readers get the owner view only from the credential', () => {
  it('no caller passes the request user id straight into a by-id image reader', () => {
    expect(offenders()).toEqual([]);
  });

  it('the matcher sees the shapes it guards against', () => {
    const sample = `getImage({ id, userId: ctx.user?.id }); getImageDetail({ id, userId: user?.id });
      assertImageVisibleToViewer({ id, userId: caller.user.id, isModerator });`;
    const hits = READERS.flatMap((name) => callArgs(sample, name)).filter((a) =>
      RAW_VIEWER.test(a)
    );
    expect(hits).toHaveLength(3);
  });
});
