import * as z from 'zod';
import { logToAxiom } from '~/server/logging/client';
import { moderatorApp } from '~/server/services/moderator-app.service';
import { createJob } from './job';

/** Daily, on the moderator spoke, which owns the table: clears the V3 Lab's upload hashes past a year. */
export const v3LabHashPurgeJob = createJob(
  'v3-lab-hash-purge',
  '41 5 * * *',
  async () => {
    // The spoke answers `modActionResponse`: `{ ok, result }`.
    const { result } = z
      .object({ result: z.object({ cleared: z.number() }) })
      .parse(await moderatorApp.v3LabHashPurge());
    logToAxiom({ name: 'v3-lab-hash-purge', payload: result });
    return result;
  },
  { lockExpiration: 5 * 60 }
);
