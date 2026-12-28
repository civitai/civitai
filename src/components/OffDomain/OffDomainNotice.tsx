import { Anchor, Text } from '@mantine/core';

/** Something this domain will not show for its rating: say so, and link to it on civitai.red. */
export function OffDomainNotice({
  noun,
  count,
  href,
  testId,
}: {
  noun: string;
  /** For a list that left some out: "{count} {noun}(s) here", rather than "This {noun}". */
  count?: number;
  href: string;
  testId?: string;
}) {
  const plural = count !== undefined && count !== 1;
  const subject =
    count === undefined
      ? `This ${noun} isn't`
      : `${count} ${noun}${plural ? 's' : ''} here ${plural ? "aren't" : "isn't"}`;
  return (
    <Text size="xs" c="dimmed" data-testid={testId}>
      {subject} available on civitai.com.{' '}
      <Anchor href={href} inherit>
        See {plural ? 'them' : 'it'} on civitai.red
      </Anchor>
    </Text>
  );
}
