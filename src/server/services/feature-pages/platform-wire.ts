import * as z from 'zod';

// Literals of the data.civitai.com Comments write path. They change only together with the
// platform; nothing else in the app spells them.
export const PLATFORM_MOD_VERDICT_PATH = '/internal/verdict/mod';
export const PLATFORM_COMMENTS_READ_PATH = '/internal/comments';
export const PLATFORM_HANDLE_PATH = '/internal/handle';
export const PLATFORM_SUBJECT_PATH = '/internal/subject';
export const PLATFORM_FEATURE_PAGES_APP = 'feature-pages';
export const PLATFORM_COMMENTS_PAGE_LIMIT = 500;

/** Refusal codes the platform answers that are final for the record they name. */
export const PlatformRefusal = {
  UnknownSubject: 'unknown_subject',
  Removed: 'removed',
  /** The author was erased: final for every comment of theirs. */
  Erased: 'erased',
} as const;
/** A missing route, which is a deploy gap and is retried, never a refusal. */
export const PLATFORM_ROUTE_MISSING = 'not_found';

export const platformRefusalSchema = z.object({
  code: z.string(),
  message: z.string().optional(),
  details: z.record(z.string(), z.unknown()).nullish(),
});

export const subjectLookupSchema = z.object({ urn: z.string(), known: z.literal(true) });

export const viewerHandleSchema = z.object({ author: z.string().regex(/^h1:[0-9a-f]{64}$/) });

export const commentsPageSchema = z.object({
  items: z.array(
    z.object({
      urn: z.string(),
      digest: z.string().nullish(),
      retracted: z.boolean().optional(),
      removed: z.boolean().optional(),
      verdict: z
        .object({
          source: z.string(),
          verdict: z.enum(['visible', 'hidden', 'removed']),
          at: z.string().nullish(),
        })
        .nullable(),
    })
  ),
  next: z.string().nullable(),
});
export type PlatformCommentItem = z.infer<typeof commentsPageSchema>['items'][number];
