import * as z from 'zod';
import { TRAINING_RUN_ID_PATTERN } from '@civitai/shared/training-options';
import { MAX_BLOB_ARCHIVE_ENTRIES } from '~/server/services/orchestrator/blobArchive';

const MAX_PARTS = 10;

export const studioEpochArchiveSchema = z.object({
  workflowId: z.string().regex(TRAINING_RUN_ID_PATTERN),
  parts: z
    .array(
      z.object({
        // The orchestrator strips path components from entry names; refuse them rather than rely on it.
        archiveName: z
          .string()
          .min(1)
          .max(200)
          .regex(/^[^/\\]+\.zip$/),
        entries: z
          .array(
            z.object({
              blobId: z.string().min(1).max(200),
              fileName: z
                .string()
                .min(1)
                .max(200)
                .regex(/^[^/\\]+$/),
            })
          )
          .min(1)
          .max(MAX_BLOB_ARCHIVE_ENTRIES),
      })
    )
    .min(1)
    .max(MAX_PARTS),
});
export type StudioEpochArchiveInput = z.infer<typeof studioEpochArchiveSchema>;
