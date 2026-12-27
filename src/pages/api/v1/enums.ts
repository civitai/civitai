import { ModelType } from '~/shared/utils/prisma/enums';
import type { NextApiRequest, NextApiResponse } from 'next';
import { constants } from '~/server/common/constants';
import { baseModelKeys, getSelectableBaseModels } from '@civitai/shared/basemodel2';

export default async function enums(req: NextApiRequest, res: NextApiResponse) {
  return res.status(200).json({
    ModelType: Object.values(ModelType),
    ModelFileType: constants.modelFileTypes,
    ActiveBaseModel: getSelectableBaseModels().map((b) => b.key),
    BaseModel: baseModelKeys,
    BaseModelType: constants.baseModelTypes,
  });
}
