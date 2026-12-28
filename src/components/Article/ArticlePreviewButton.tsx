import { Button } from '@mantine/core';
import { IconEye } from '@tabler/icons-react';
import { useRef, useState } from 'react';
import type { ArticlePreviewDraft } from '~/components/Article/ArticlePreviewModal';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { showErrorNotification } from '~/utils/notifications';

/** Shows what is in the form now, saved or not, laid out as the article page. */
export function ArticlePreviewButton({ getDraft }: { getDraft: () => ArticlePreviewDraft }) {
  const [loading, setLoading] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);

  const open = async () => {
    setLoading(true);
    try {
      const { ArticlePreviewModal } = await import('./ArticlePreviewModal');
      dialogStore.trigger({
        component: ArticlePreviewModal,
        props: { draft: getDraft() },
        options: { onClose: () => buttonRef.current?.focus() },
      });
    } catch (error) {
      showErrorNotification({ title: 'Could not open the preview', error: error as Error });
    } finally {
      setLoading(false);
    }
  };

  return (
    <Button
      ref={buttonRef}
      variant="subtle"
      size="compact-sm"
      type="button"
      fullWidth
      loading={loading}
      leftSection={<IconEye size={16} />}
      onClick={open}
    >
      Preview as a reader
    </Button>
  );
}
