import type { ReactNode } from 'react';
import { NotFound } from '~/components/AppLayout/NotFound';
import { PageLoader } from '~/components/PageLoader/PageLoader';
import { useTreeFarmAccess } from './tree-farm.data';

/** Shows its children only to viewers the server lets read the event (preview or open window). */
export function TreeFarmGate({ children }: { children: ReactNode }) {
  const { isLoading, canRead } = useTreeFarmAccess();
  if (isLoading) return <PageLoader />;
  return canRead ? <>{children}</> : <NotFound />;
}
