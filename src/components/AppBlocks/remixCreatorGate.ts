import { sanitizeAppChromeName } from '~/components/AppBlocks/appChromeName';
import { compileRemixApp } from '~/shared/remix-apps/compile';
import { replayRemixApp } from '~/shared/remix-apps/replay';
import {
  REMIX_USER_SOURCE_MAX_BYTES,
  remixAppSubmitSchema,
  remixDeclarativeSpecSchema,
  userRemixSlugPrefix,
  type RemixDeclarativeSpec,
} from '~/shared/remix-apps/row.schema';
import { remixSourceSpec, remixSpecToSource } from '~/shared/remix-apps/spec-source';
import {
  validateRemixApp,
  type RemixGraphNode,
  type RemixValidationIssue,
} from '~/shared/remix-apps/validate';

/**
 * The decision and copy layer for the Remix App Creator's three host messages:
 * `VALIDATE_REMIX_SPEC`, `OPEN_REMIX_PREVIEW` and `SUBMIT_REMIX_APP`. Pure, like
 * `runTrainingGate.ts`; `PageBlockHost` wires it.
 *
 * Only the creator app may send them, and only with `remix-app-creator` on: the creator acts for
 * the viewer, so they are bound to its app id here, never to a scope another app could be granted.
 * A submit publishes code under the viewer's name, so it runs only after a confirm in host chrome
 * that shows what the validated spec makes the app say, never the block's own copy.
 */

/**
 * The creator app's App Blocks app id. Until that app is registered this is a value no app id
 * takes, so every app is refused.
 */
export const REMIX_APP_CREATOR_APP_ID = 'unregistered:remix-app-creator';

export const REMIX_CREATOR_HOST_ERRORS = [
  'not the remix app creator',
  'remix app creator is off',
  'block is not ready',
  'sign in to build remix apps',
  'invalid request',
  'invalid spec',
  /** Submit only: the page is in mod review. */
  'review-mode',
  /** Submit only: the page token is not the session viewer's, or the session changed under the card. */
  'no block token',
  /** A request id already waiting on a card. */
  'duplicate request',
  'declined',
] as const;

export type RemixCreatorRefusal = (typeof REMIX_CREATOR_HOST_ERRORS)[number];

export function remixCreatorRefusal({
  appId,
  flagOn,
  ready,
  signedIn,
  creatorAppId = REMIX_APP_CREATOR_APP_ID,
}: {
  appId: string;
  flagOn: boolean;
  ready: boolean;
  signedIn: boolean;
  creatorAppId?: string;
}): RemixCreatorRefusal | null {
  if (appId !== creatorAppId) return 'not the remix app creator';
  if (!flagOn) return 'remix app creator is off';
  if (!ready) return 'block is not ready';
  if (!signedIn) return 'sign in to build remix apps';
  return null;
}

/** The request id of a well-formed request, or `null` when there is nothing to reply to. */
export function remixCreatorRequestId(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return null;
  const { requestId } = raw as { requestId?: unknown };
  return typeof requestId === 'string' && requestId.length > 0 && requestId.length <= 128
    ? requestId
    : null;
}

export type RemixDraftValidation =
  | {
      ok: true;
      spec: RemixDeclarativeSpec;
      /** The module a submit sends, built from `spec` and re-read back to it byte for byte. */
      source: string;
      graph: RemixGraphNode;
      issues: RemixValidationIssue[];
    }
  | { ok: false; problems: RemixSpecProblem[] };

/** Why a spec is not one a module can be built from; `path` is into the spec. */
export type RemixSpecProblem = { path: (string | number)[]; message: string };

const problem = (message: string, path: (string | number)[] = []): RemixSpecProblem => ({
  path,
  message,
});

/**
 * A draft spec checked the way a submit will be: the strict schema, then the module it builds,
 * read back to the same spec and rebuilt to the same bytes, then a dry run down every path in this
 * process on placeholder images. Nothing here reaches the server or the runner.
 */
export async function validateRemixDraft(raw: unknown): Promise<RemixDraftValidation> {
  const parsed = remixDeclarativeSpecSchema.safeParse(raw);
  if (!parsed.success)
    return {
      ok: false,
      problems: parsed.error.issues.map((i) =>
        problem(
          i.message,
          i.path.filter((p): p is string | number => typeof p !== 'symbol')
        )
      ),
    };
  const spec = parsed.data;
  let source: string;
  try {
    source = remixSpecToSource(spec);
  } catch (error) {
    return {
      ok: false,
      problems: [problem(error instanceof Error ? error.message : String(error))],
    };
  }
  if (new TextEncoder().encode(source).length > REMIX_USER_SOURCE_MAX_BYTES)
    return {
      ok: false,
      problems: [problem(`The app's module is over ${REMIX_USER_SOURCE_MAX_BYTES / 1024} KiB`)],
    };
  // Reads the module's header back and rebuilds it, byte for byte.
  const read = remixSourceSpec(source);
  if (!read)
    return { ok: false, problems: [problem('The module does not read back to this spec')] };

  const app = compileRemixApp({ slug: 'draft', name: 'Draft', version: 1 }, read.spec);
  const { graph, issues } = await validateRemixApp((source_, log, references) =>
    replayRemixApp(app, source_, log, references)
  );
  return { ok: true, spec: read.spec, source, graph, issues };
}

const listingSchema = remixAppSubmitSchema.omit({ source: true });
export type RemixCreatorListing = ReturnType<typeof listingSchema.parse>;

export function parseRemixListing(raw: unknown): RemixCreatorListing | null {
  const parsed = listingSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * The confirm's text: every string the module puts in front of a viewer or into a prompt, from the
 * validated spec and listing. Fragments and wraps are prompt text too, so they are shown.
 */
export type RemixSubmitConsentCopy = {
  title: string;
  confirmLabel: string;
  appName: string;
  slug: string;
  listing: { title: string; description?: string; icon: string };
  asks: {
    prompt: string;
    /** A text ask's wrap around a non-blank answer. */
    wrap: { before: string; after: string } | null;
    options: { label: string; fragments: { key: string; text: string }[] }[];
  }[];
  stepPrompts: string[];
  /** Set when the viewer already has an app at this slug. */
  replaces: string | null;
};

export function buildRemixSubmitConsentCopy({
  appName,
  viewerId,
  listing,
  spec,
  existingSlugs,
}: {
  appName: string;
  viewerId: number;
  listing: RemixCreatorListing;
  spec: RemixDeclarativeSpec;
  existingSlugs: readonly string[];
}): RemixSubmitConsentCopy {
  const slug = `${userRemixSlugPrefix(viewerId)}${listing.name}`;
  return {
    title: 'Submit this remix app for review?',
    confirmLabel: 'Submit for review',
    appName: sanitizeAppChromeName(appName) ?? 'This app',
    slug,
    listing: { title: listing.title, description: listing.description, icon: listing.icon },
    asks: spec.asks.map((ask) => ({
      prompt: ask.prompt,
      wrap: ask.kind === 'text' && ask.wrap ? ask.wrap : null,
      options:
        ask.kind === 'choice'
          ? ask.options.map((o) => ({
              label: o.label,
              fragments: Object.entries(o.fragments).map(([key, text]) => ({ key, text })),
            }))
          : [],
    })),
    stepPrompts: spec.steps.flatMap((step) => (step.kind === 'image' ? [step.prompt] : [])),
    replaces: existingSlugs.includes(slug)
      ? `This replaces your app ${slug}, and it leaves the menu until it is approved again`
      : null,
  };
}

/**
 * The user id a block token names, read without verifying it. The submit runs on the session, so
 * this only checks that the token on this page is the session viewer's before acting for them.
 */
export function blockTokenSubject(token: string): number | null {
  const payload = token.split('.')[1];
  if (!payload) return null;
  try {
    const json = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
    const { sub } = JSON.parse(json) as { sub?: unknown };
    // `user:<id>`, as the mint writes it; an anonymous token's is `anon`.
    const match = typeof sub === 'string' ? /^user:([1-9][0-9]*)$/.exec(sub) : null;
    const id = match ? Number(match[1]) : NaN;
    return Number.isSafeInteger(id) ? id : null;
  } catch {
    return null;
  }
}
