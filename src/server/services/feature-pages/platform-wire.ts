import * as z from 'zod';

// Literals of the data.civitai.com Comments write path. They change only together with the
// platform; nothing else in the app spells them.
export const PLATFORM_HANDLE_PATH = '/internal/handle';
export const PLATFORM_SUBJECT_PATH = '/internal/subject';
export const PLATFORM_VOTES_ERASE_PATH = '/internal/votes/erase';

/** Refusal codes the platform answers that are final for the record they name. */
export const PlatformRefusal = {
  UnknownSubject: 'unknown_subject',
} as const;
/** A missing route, which is a deploy gap and is retried, never a refusal. */
export const PLATFORM_ROUTE_MISSING = 'not_found';
/** The votes are gone from every answer, but the platform must still be called to rewrite its file. */
export const PLATFORM_REWRITE_OWED = 'rewrite_owed';

export const platformRefusalSchema = z.object({
  code: z.string(),
  message: z.string().optional(),
  details: z.record(z.string(), z.unknown()).nullish(),
});

export const votesErasedSchema = z.object({
  removed: z.number().int().nonnegative(),
  records: z.number().int().nonnegative(),
});

export const subjectLookupSchema = z.object({ urn: z.string(), known: z.literal(true) });

export const viewerHandleSchema = z.object({ author: z.string().regex(/^h1:[0-9a-f]{64}$/) });
