import { Button, CopyButton, Group, Input, Stack, Textarea } from '@mantine/core';
import { IconMarkdown } from '@tabler/icons-react';
import { useState } from 'react';
import slugify from 'slugify';
import { openContentDialog } from '~/components/Dialog/Common/ContentDialog';
import { showErrorNotification } from '~/utils/notifications';

/** Exports what is in the editor now, saved or not. */
export function ArticleMarkdownExport({ title, content }: { title: string; content: string }) {
  const [loading, setLoading] = useState(false);

  const open = async () => {
    setLoading(true);
    try {
      const { articleHtmlToMarkdown } = await import('./article-markdown');
      const markdown = articleHtmlToMarkdown(content, title);
      openContentDialog({
        title: 'Export as Markdown',
        size: 'lg',
        children: <MarkdownPreview markdown={markdown} title={title} />,
      });
    } catch (error) {
      showErrorNotification({
        title: 'Could not export this article',
        error: error as Error,
      });
    } finally {
      setLoading(false);
    }
  };

  return (
    <Input.Wrapper
      label="Markdown"
      description="Copy or download this article as Markdown, with any unsaved changes."
    >
      <Button
        mt="xs"
        size="xs"
        fullWidth
        variant="default"
        type="button"
        loading={loading}
        disabled={!content}
        leftSection={<IconMarkdown size={16} />}
        onClick={open}
      >
        Export as Markdown
      </Button>
    </Input.Wrapper>
  );
}

function MarkdownPreview({ markdown, title }: { markdown: string; title: string }) {
  const download = () => {
    const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${slugify(title, { lower: true, strict: true }) || 'article'}.md`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  return (
    <Stack>
      <Textarea aria-label="Markdown" readOnly autosize minRows={8} maxRows={18} value={markdown} />
      <Group justify="flex-end">
        <Button variant="default" onClick={download}>
          Download .md
        </Button>
        <CopyButton value={markdown}>
          {({ copied, copy }) => <Button onClick={copy}>{copied ? 'Copied' : 'Copy'}</Button>}
        </CopyButton>
      </Group>
    </Stack>
  );
}
