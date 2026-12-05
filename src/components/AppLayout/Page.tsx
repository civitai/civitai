import type { NextPage } from 'next';
import type { UseFeatureFlagsReturn } from '~/providers/FeatureFlagsProvider';

type PageOptions = {
  getLayout?: (page: React.ReactElement) => JSX.Element;
  InnerLayout?: (page: { children: React.ReactElement }) => JSX.Element;
  features?: (features: UseFeatureFlagsReturn) => boolean;
  subNav?: React.ReactNode | null;
  /** A second sticky row under the site sub-nav, for navigation that belongs to this page. */
  pageNav?: React.ReactNode;
  left?: React.ReactNode;
  right?: React.ReactNode;
  main?: React.ReactNode;
  scrollable?: boolean;
  header?: React.ReactNode | null;
  footer?: React.ReactNode | null;
  announcements?: React.ReactNode;
  browsingLevel?: number;
};

export type CustomNextPage = NextPage<any> & PageOptions;

export function Page(Component: CustomNextPage, options?: PageOptions) {
  Component.getLayout = options?.getLayout;
  Component.InnerLayout = options?.InnerLayout;
  Component.features = options?.features;
  Component.subNav = options?.subNav;
  Component.pageNav = options?.pageNav;
  Component.left = options?.left;
  Component.right = options?.right;
  Component.main = options?.main;
  Component.scrollable = options?.scrollable;
  Component.footer = options?.footer;
  Component.announcements = options?.announcements;
  Component.browsingLevel = options?.browsingLevel;
  Component.header = options?.header;

  return Component;
}
