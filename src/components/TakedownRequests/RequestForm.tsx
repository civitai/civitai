import { Alert, Anchor, Button, Checkbox, Stack, Text, Title } from '@mantine/core';
import { useRef, useState } from 'react';
import {
  TurnstilePrivacyNotice,
  TurnstileWidget,
  type TurnstileWidgetRef,
} from '~/components/TurnstileWidget/TurnstileWidget';
import { env } from '~/env/client';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import type { RequestForm as Form } from '~/server/services/takedown-requests.service';
import { trpc } from '~/utils/trpc';
import { cleanValues, RequestFields, type FieldValues } from './RequestFields';

export function RequestForm({ form }: { form: Form }) {
  // One id per page load: a resubmit after a timeout files nothing new.
  const [submissionId] = useState(() => crypto.randomUUID());
  const [values, setValues] = useState<FieldValues>({});
  const [token, setToken] = useState<string | null>(null);
  // Only a moderator's flag is kept (the router drops it for anyone else).
  const isModerator = !!useCurrentUser()?.isModerator;
  const [isTest, setIsTest] = useState(false);
  const turnstile = useRef<TurnstileWidgetRef>(null);
  const submit = trpc.takedownRequest.submit.useMutation({
    // A checked token is spent, whatever the answer.
    onSettled: () => {
      setToken(null);
      turnstile.current?.reset();
    },
  });
  const result = submit.data;
  const { mailbox } = form;

  if (result?.ok)
    return (
      <Stack gap="sm">
        <Title order={2}>We received your request</Title>
        {result.receiptUnsent ? (
          <Text>
            Your case number is <strong>{result.publicRef}</strong>. Please write it down. We saved
            your request, but we couldn&apos;t email you a receipt. To check on your request or add
            information, write to <Anchor href={`mailto:${mailbox}`}>{mailbox}</Anchor> and include
            your case number.
          </Text>
        ) : (
          <Text>
            Your case number is <strong>{result.publicRef}</strong>. Please write it down.
            We&apos;re emailing you a private link where you can check the status and add
            information. Keep that link private. If the email doesn&apos;t arrive within an hour,
            check your spam folder, then write to{' '}
            <Anchor href={`mailto:${mailbox}`}>{mailbox}</Anchor> and include your case number.
          </Text>
        )}
      </Stack>
    );

  const refused = result && !result.ok ? result : null;
  const showError = !!submit.error || (!!refused && !refused.fieldErrors);
  // The moderator app's own refusals (too many requests, a closed form) are worded for people.
  const refusalText =
    refused && !refused.fieldErrors && refused.status && refused.status < 500
      ? refused.message
      : null;

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!token) return;
        submit.mutate({
          processKey: form.key,
          submissionId,
          values: cleanValues(form.fields, values),
          turnstileToken: token,
          isTest: isModerator ? isTest : undefined,
        });
      }}
    >
      <Stack gap="lg">
        <RequestFields
          fields={form.fields}
          values={values}
          errors={refused?.fieldErrors}
          disabled={submit.isPending}
          sending="request"
          onChange={(id, v) => setValues((s) => ({ ...s, [id]: v }))}
        />
        {isModerator && (
          <Checkbox
            label="File as a test case (moderators only)"
            checked={isTest}
            disabled={submit.isPending}
            onChange={(e) => setIsTest(e.currentTarget.checked)}
          />
        )}
        {showError && (
          <Alert color="red">
            {refusalText ?? (
              <>
                We couldn&apos;t submit your request. Please try again, or email{' '}
                <Anchor href={`mailto:${mailbox}`}>{mailbox}</Anchor>.
              </>
            )}
          </Alert>
        )}
        {refused?.fieldErrors && (
          <Alert color="red">
            Your request was not sent. Please fix the answers marked above and submit again.
          </Alert>
        )}
        <TurnstileWidget
          ref={turnstile}
          siteKey={env.NEXT_PUBLIC_CLOUDFLARE_TURNSTILE_SITEKEY}
          options={{ size: 'flexible', action: 'takedown-intake' }}
          onSuccess={setToken}
          onExpire={() => setToken(null)}
        />
        <TurnstilePrivacyNotice c="dimmed" />
        <Button type="submit" loading={submit.isPending} disabled={!token}>
          Submit
        </Button>
      </Stack>
    </form>
  );
}
