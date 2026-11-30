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
];

const RAW_VIEWER = /\b(userId|viewer):\s*((ctx|caller|viewer)\.user[?!]?(\.id)?|user[?!]?\.id)\b/;
/** A `userId` bound straight from the request's user, as `const userId = ctx.user?.id` or `const { id: userId } = ctx.user`. */
const RAW_BINDING =
  /\b(?:const|let)\s+(?:userId\s*=\s*(?:ctx|caller|viewer)\.user[?!]?\.id|\{[^}]*\bid:\s*userId\b[^}]*\}\s*=\s*(?:ctx|caller)\.user\b)/;
/** A call argument naming `userId` by shorthand (`{ id, userId }`). */
const SHORTHAND_USER_ID = /[{,]\s*userId\s*[,}]/;

/** The argument text of every call to `name` in `source`, by bracket matching. */
function callArgs(source: string, name: string): string[] {
  return calls(source, name).map((c) => c.args);
}

/** Each call to `name` in `source`: its argument text and where the call starts. */
function calls(source: string, name: string): { args: string; at: number }[] {
  const found: { args: string; at: number }[] = [];
  const call = new RegExp(`\\b${name}\\(`, 'g');
  for (const match of source.matchAll(call)) {
    let depth = 0;
    const start = match.index + match[0].length - 1;
    for (let i = start; i < source.length; i++) {
      if (source[i] === '(') depth++;
      else if (source[i] === ')' && --depth === 0) {
        found.push({ args: source.slice(start, i + 1), at: match.index });
        break;
      }
    }
  }
  return found;
}

/** The text from the start of the top-level declaration holding `at` up to `at`. */
function enclosingDeclaration(source: string, at: number): string {
  const before = source.slice(0, at);
  const start = Math.max(
    ...['\nexport ', '\nfunction ', '\nasync function ', '\nconst '].map((s) =>
      before.lastIndexOf(s)
    )
  );
  return before.slice(Math.max(start, 0));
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
      for (const { args, at } of calls(source, name)) {
        if (RAW_VIEWER.test(args)) out.push(`${file}: ${name}(${args.match(RAW_VIEWER)?.[0]})`);
        else if (SHORTHAND_USER_ID.test(args) && RAW_BINDING.test(enclosingDeclaration(source, at)))
          out.push(`${file}: ${name}(userId shorthand)`);
      }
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

  it('the matcher sees a shorthand userId bound from the request user, and a non-null id', () => {
    const shorthand = `const userId = ctx.user?.id; assertImageVisibleToViewer({ id, userId });`;
    const destructured = `const { id: userId } = ctx.user; getImage({ id, userId, isModerator });`;
    const gated = `const userId = ownerOrModeratorViewer(ctx)?.id; getImage({ id, userId });`;
    expect(RAW_BINDING.test(shorthand) && SHORTHAND_USER_ID.test('({ id, userId })')).toBe(true);
    expect(RAW_BINDING.test(destructured)).toBe(true);
    expect(RAW_BINDING.test(gated)).toBe(false);
    expect(RAW_VIEWER.test('({ id, userId: ctx.user!.id })')).toBe(true);
  });
});
