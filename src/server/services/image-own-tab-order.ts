import { ImageSort } from '~/server/common/enums';

// The owner's media tab keeps the feed's order: by `sortAt` (when the post went live), not upload.
export function ownTabOrderBy(sort: ImageSort) {
  const direction = sort === ImageSort.Oldest ? 'ASC' : 'DESC';
  return `i."sortAt" ${direction}, i."id" ${direction}`;
}
