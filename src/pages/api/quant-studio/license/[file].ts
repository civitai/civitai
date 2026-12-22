import { QUANT_LICENSE_FILES } from '@civitai/shared/quant-license';
import type { NextApiRequest, NextApiResponse } from 'next';
import { getStaticContent } from '~/server/services/content.service';
import { PublicEndpoint } from '~/server/utils/endpoint-helpers';

/** The license copy offered with a quant, as a text file. */
export default PublicEndpoint(async (req: NextApiRequest, res: NextApiResponse) => {
  const file = String(req.query.file);
  if (!Object.hasOwn(QUANT_LICENSE_FILES, file))
    return res.status(404).json({ error: 'Not found' });
  const name = QUANT_LICENSE_FILES[file as keyof typeof QUANT_LICENSE_FILES];
  const { content } = await getStaticContent({ slug: ['licenses', name] });
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="LICENSE-${file}.txt"`);
  return res.status(200).send(content);
});
