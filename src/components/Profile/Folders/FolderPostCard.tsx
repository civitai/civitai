import { PostsCard } from '~/components/Post/Infinite/PostsCard';
import type { PostsInfiniteModel } from '~/server/services/post.service';

/** The feed's post card at the folder grid's 7:9 shape; PostsCard fills whatever box it is given. */
export function FolderPostCard({ data }: { data: PostsInfiniteModel }) {
  return (
    <div className="aspect-[7/9] [&>*]:h-full">
      <PostsCard data={data} />
    </div>
  );
}
