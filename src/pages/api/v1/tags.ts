import { TagTarget } from '~/shared/utils/prisma/enums';
import type { NextApiRequest, NextApiResponse } from 'next';
import { publicApiContext2 } from '~/server/public-api-context';

import { handleEndpointError, PublicEndpoint } from '~/server/utils/endpoint-helpers';
import { getNextPage, getPaginationLinks } from '~/server/utils/pagination-helpers';

export default PublicEndpoint(async function handler(req: NextApiRequest, res: NextApiResponse) {
  const apiCaller = await publicApiContext2(req, res);
  try {
    const { items, ...metadata } = await apiCaller.tag.getAll({
      ...req.query,
      withModels: true,
      entityType: [TagTarget.Model],
    });
    const { baseUrl, ...links } =
      'totalPages' in metadata
        ? getPaginationLinks({ ...metadata, req })
        : getNextPage({ req, nextCursor: metadata.nextCursor });

    res.status(200).json({
      items:
        items?.map(({ models = [], name }) => ({
          name,
          link: `${baseUrl.origin}/api/v1/models?tag=${name}`,
        })) ?? [],
      metadata: {
        ...metadata,
        ...links,
      },
    });
  } catch (error) {
    // civitai#3845 (population B) — see the note on `v1/creators.ts`. Same
    // hand-rolled copy, same drift, same delegation.
    handleEndpointError(res, error);
    return;
  }
});
