import { Anchor, Button, Modal, Stack, Text } from '@mantine/core';
import { IconDownload } from '@tabler/icons-react';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import { quantLicense } from '~/components/QuantStudio/quant-license';

export default function QuantLicenseModal({ baseModel }: { baseModel: string | null }) {
  const dialog = useDialogContext();
  const license = quantLicense(baseModel);
  return (
    <Modal {...dialog} title="Your download has started" size="md">
      <Stack gap="sm">
        <Text size="sm">
          Converted from the original by Civitai. The model&apos;s license still applies
          {license && (
            <>
              :{' '}
              <Anchor
                href={license.url}
                target="_blank"
                rel="nofollow noreferrer"
                td="underline"
                inherit
              >
                {license.name}
              </Anchor>
            </>
          )}
          .
        </Text>
        {license?.filePath && (
          <Button
            component="a"
            href={license.filePath}
            download
            variant="light"
            leftSection={<IconDownload size={16} />}
          >
            Download license file
          </Button>
        )}
      </Stack>
    </Modal>
  );
}
