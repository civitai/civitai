import type { ReactNode } from 'react';
import { FixedSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { SearchUploadHero } from '~/components/Image/Infinite/ImageFeedSearchSummary';
import { SearchUploadDropOverlayView } from '~/components/Search/ImageSearchUpload/SearchUploadDropOverlay';
import type {
  SearchUpload,
  SearchUploadErrorKind,
} from '~/components/Search/ImageSearchUpload/search-upload.store';

// Drop-to-search, design A: the page-wide drop overlay and the /images header for an upload. The
// page around them is a stand-in; open a story at each width to check nothing grows with it.

const base = {
  id: 1,
  userId: 1,
  fileName: 'fox.png',
  previewUrl: '/images/controlnets/test-image-1.jpg',
};
const ready: SearchUpload = { ...base, step: 'ready', uploadId: 'u', url: 'https://x/blob' };

function Page({ children }: { children?: ReactNode }) {
  return (
    <FixedSessionProvider user={{ id: 1, username: 'moderator', isModerator: true }}>
      <div className="fixed inset-0 overflow-auto bg-white dark:bg-dark-7">
        <div className="flex h-[60px] items-center gap-3 border-b border-gray-2 px-4 dark:border-dark-5">
          <span className="font-bold text-black dark:text-white">civitai</span>
          <div className="h-9 max-w-xl flex-1 rounded-md bg-gray-1 dark:bg-dark-6" />
        </div>
        <div className="flex flex-col gap-4 p-4">
          {children}
          <div className="2xl:grid-cols-8 grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
            {Array.from({ length: 24 }, (_, i) => (
              <div key={i} className="aspect-[7/9] rounded-lg bg-gray-2 dark:bg-dark-5" />
            ))}
          </div>
        </div>
      </div>
    </FixedSessionProvider>
  );
}

const Hero = ({ upload, error }: { upload: SearchUpload; error?: SearchUploadErrorKind }) => (
  <Page>
    <SearchUploadHero upload={upload} error={error} />
  </Page>
);

export const Dragging = () => (
  <>
    <Page />
    <SearchUploadDropOverlayView />
  </>
);
export const Uploading = () => <Hero upload={{ ...base, step: 'uploading' }} />;
export const Checking = () => <Hero upload={{ ...ready, step: 'checking' }} />;
export const Results = () => <Hero upload={ready} />;
export const Refused = () => (
  <Hero upload={{ ...base, step: 'error', error: 'refused' }} error="refused" />
);
export const Expired = () => <Hero upload={ready} error="expired" />;
