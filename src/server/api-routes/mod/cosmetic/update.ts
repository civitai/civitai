import * as z from 'zod';
import { updateCosmetic } from '~/server/services/cosmetic.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';
import { cosmeticId, cosmeticShape } from '~/server/schema/moderator/cosmetic';

export default defineModeratorEndpoint('cosmetic.update', {
  summary: 'Change a cosmetic.',
  returns: '{ id }',
  notes: [
    'Every field is optional; omitted ones are left as they are.',
    '`data` merges into the stored data key by key: send only the keys to change, and list keys to remove in `unsetData`.',
  ],
  rateLimit: { max: 30, windowSeconds: 60 },
  input: cosmeticShape.partial().extend({
    cosmeticId: cosmeticId.describe('The cosmetic to change.'),
    unsetData: z.array(z.string()).max(50).optional().describe('Keys to remove from `data`.'),
  }),
  async handler(input) {
    const { cosmeticId: id, unsetData, ...patch } = input;
    const cosmetic = await updateCosmetic({ id, data: patch as never, unsetData });
    return { id: cosmetic.id, affected: { cosmeticIds: [cosmetic.id] } };
  },
});
