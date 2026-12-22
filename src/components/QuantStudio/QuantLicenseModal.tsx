import type { QuantNotice } from '@civitai/shared/quant-license';
import { Anchor, Button, Modal, Stack, Text } from '@mantine/core';
import { IconDownload } from '@tabler/icons-react';
import { useDialogContext } from '~/components/Dialog/DialogProvider';

export default function QuantLicenseModal({ notice }: { notice: QuantNotice }) {
  const dialog = useDialogContext();
  return (
    <Modal {...dialog} title="Your download has started" size="md">
      <Stack gap="sm">
        <Text size="sm">
          {notice.before}
          <Anchor
            href={notice.license.url}
            target="_blank"
            rel="nofollow noreferrer"
            underline="always"
            inherit
          >
            {notice.license.name}
          </Anchor>
          {notice.after}
        </Text>
        <Button
          component="a"
          href={notice.filePath}
          download
          variant="light"
          leftSection={<IconDownload size={16} />}
        >
          Download license file
        </Button>
      </Stack>
    </Modal>
  );
}
