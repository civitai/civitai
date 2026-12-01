import { Stack, Button, Modal, Group } from '@mantine/core';
import { LinkType } from '~/shared/utils/prisma/enums';
import { useSession } from '~/providers/SessionProvider';
import { useEffect } from 'react';
import * as z from 'zod';
import { useForm } from '~/libs/form/hooks/useForm';
import { Form } from '~/libs/form/components/Form';
import { InputText } from '~/libs/form/inputs/InputText';
import { showErrorNotification } from '~/utils/notifications';
import { zc } from '~/utils/schema-helpers';
import { trpc } from '~/utils/trpc';

const schema = z.object({
  url: zc.safeUrl,
});

export function SocialLinkModal({
  selected,
  onClose,
}: {
  selected?: {
    id?: number;
    type: LinkType;
    url?: string;
  };
  onClose: () => void;
}) {
  const utils = trpc.useUtils();
  const { data: session } = useSession();

  const form = useForm({ schema, defaultValues: selected });

  const { mutate, isPending: isLoading } = trpc.userLink.upsert.useMutation({
    onSuccess: () => {
      utils.userLink.invalidate();
      onClose();
    },
  });

  const handleSubmit = (data: z.infer<typeof schema>) => {
    if (!session?.user?.id || !selected) return;
    mutate({ ...selected, ...data });
  };

  useEffect(() => {
    form.reset(selected);
  }, [selected]); //eslint-disable-line

  return (
    <Modal opened={!!selected} onClose={onClose} centered withCloseButton={false}>
      <Form
        form={form}
        onSubmit={handleSubmit}
        onError={(err) => {
          console.error(err);
          showErrorNotification({
            error: new Error('Please check the fields marked with red to fix the issues.'),
            title: 'Form Validation Failed',
          });
        }}
      >
        <Stack>
          <InputText
            name="url"
            label={selected?.type === LinkType.Social ? 'Social Link' : 'Sponsorship Link'}
            required
          />
          <Group justify="space-between" grow>
            <Button onClick={onClose} variant="default">
              Cancel
            </Button>
            <Button loading={isLoading} type="submit">
              Submit
            </Button>
          </Group>
        </Stack>
      </Form>
    </Modal>
  );
}
