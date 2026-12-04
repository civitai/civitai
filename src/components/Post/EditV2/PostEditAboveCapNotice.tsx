import { OffDomainNotice } from '~/components/OffDomain/OffDomainNotice';
import { useRedHref } from '~/hooks/useRedHref';
import type { PostDetailEditable } from '~/server/services/post.service';

/** The post's images this domain's level cap left out of the editor, linked on civitai.red. */
export function PostEditAboveCapNotice({
  post,
}: {
  post: Pick<PostDetailEditable, 'aboveCapImageCount'>;
}) {
  const redHref = useRedHref();
  if (!post.aboveCapImageCount) return null;
  return (
    <OffDomainNotice
      noun="image"
      count={post.aboveCapImageCount}
      href={redHref()}
      testId="post-edit-above-cap-images"
    />
  );
}
