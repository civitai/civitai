import { Button, Card, Group, Stack, Title } from '@mantine/core';
import * as z from 'zod';
import { useAccountContext } from '~/components/CivitaiWrapped/AccountProvider';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { Form } from '~/libs/form/components/Form';
import { InputText } from '~/libs/form/inputs/InputText';
import { useForm } from '~/libs/form/hooks/useForm';
import { showSuccessNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

export function RemoveAccountCard() {
  const user = useCurrentUser();
  const { logout } = useAccountContext();

  const {
    mutate,
    isPending: isLoading,
    error,
  } = trpc.user.delete.useMutation({
    async onSuccess(user) {
      showSuccessNotification({ message: 'Your account has been removed' });
      logout();
    },
  });

  const schema = z.object({
    username: z.string().superRefine((val, ctx) => {
      if (val !== user?.username) {
        ctx.addIssue({
          code: 'custom',
          message: 'username must match',
        });
      }
    }),
  });

  const form = useForm({ schema });

  return (
    <Card>
      <Title order={2}>Remove Account</Title>
      <Form form={form}>
        <Stack>
          <InputText name="username" description="Enter your username exactly" />
          <Group justify="flex-end">
            <Button color="red">Remove Account</Button>
          </Group>
        </Stack>
      </Form>
    </Card>
  );
}
