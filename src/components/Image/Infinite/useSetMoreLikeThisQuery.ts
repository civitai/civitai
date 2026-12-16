import { useRouter } from 'next/router';
import { removeEmpty } from '~/utils/object-helpers';

/** Writes "More like this" steering into the URL. Each change is a history entry, so Back undoes it. */
export function useSetMoreLikeThisQuery() {
  const router = useRouter();
  return (params: Record<string, string | number | undefined>) =>
    void router.push(
      { pathname: router.pathname, query: removeEmpty({ ...router.query, ...params }) },
      undefined,
      { shallow: true }
    );
}
