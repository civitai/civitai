import { RewardsEligibility } from '~/shared/utils/prisma/enums';
import type { NextApiRequest, NextApiResponse } from 'next';
import * as z from 'zod';
import { setRewardsEligibility } from '~/server/services/rewards-eligibility.service';
import { WebhookEndpoint } from '~/server/utils/endpoint-helpers';

const schema = z.object({
  userId: z.coerce.number(),
  eligibility: z.enum(RewardsEligibility),
  modId: z.coerce.number(),
});

export default WebhookEndpoint(async (req: NextApiRequest, res: NextApiResponse) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { userId, eligibility, modId } = schema.parse(req.body);

  const written = await setRewardsEligibility({
    userId,
    eligibility,
    actorId: modId,
    location: 'api:mod/set-rewards-eligibility',
  });
  if (!written) return res.status(404).json({ error: 'User not found' });

  return res.status(200).json({
    eligibility,
    userId,
  });
});
