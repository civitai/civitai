import type { GetServerSideProps } from 'next';

/** Retired: an image is dropped on the search bar instead, and the images feed answers. */
export default function SearchByImage() {
  return null;
}

export const getServerSideProps: GetServerSideProps = async () => ({
  redirect: { destination: '/images', permanent: false },
});
