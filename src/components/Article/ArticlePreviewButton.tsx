import { Button } from '@mantine/core';
import { IconEye } from '@tabler/icons-react';
import { useRef } from 'react';
import type { ArticlePreviewDraft } from '~/components/Article/ArticlePreviewModal';
import { openDialog } from '~/components/Dialog/openDialog';

/** Shows what is in the form now, saved or not, laid out as the article page. */
export function ArticlePreviewButton({ getDraft }: { getDraft: () => ArticlePreviewDraft }) {
  const buttonRef = useRef<HTMLButtonElement>(null);

  return (
    <Button
      ref={buttonRef}
      variant="subtle"
      size="compact-sm"
      type="button"
      fullWidth
      leftSection={<IconEye size={16} />}
      onClick={() =>
        openDialog(
          () => import('./ArticlePreviewModal'),
          'ArticlePreviewModal',
          { draft: getDraft() },
          { onClose: () => buttonRef.current?.focus() }
        )
      }
    >
      Preview as a reader
    </Button>
  );
}
