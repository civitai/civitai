import { Alert, Anchor, CopyButton, Group, Stack, Text } from '@mantine/core';
import { IconAlertTriangle } from '@tabler/icons-react';
import {
  ARTIFACT_NONDETERMINISTIC_WARNING,
  shortArtifactDigest,
  type ArtifactDigestComparison,
  type ReviewArtifactDigestView,
} from '~/shared/utils/app-artifact-digest';

/**
 * The request's artifact digests on the moderator review page (flag `app-blocks-artifact-digest`;
 * the server omits the field when it is off). Record + shadow: the digest of the reviewed build's
 * output, the non-binding approved-digest shadow (the reviewed digest approve saw), and how the
 * live build compared with it. Nothing here gates
 * an action.
 */

export const ARTIFACT_COMPARISON_LABEL: Record<ArtifactDigestComparison, string> = {
  match: 'match',
  mismatch: 'MISMATCH',
  no_reviewed_digest: 'no reviewed digest',
};

/** The view a request carries, if any (only the single-request read attaches one). */
export function artifactDigestOf(request: unknown): ReviewArtifactDigestView | null {
  if (!request || typeof request !== 'object' || !('artifactDigest' in request)) return null;
  const v = (request as { artifactDigest?: unknown }).artifactDigest;
  return v && typeof v === 'object' ? (v as ReviewArtifactDigestView) : null;
}

function DigestValue({ digest, testId }: { digest: string; testId: string }) {
  return (
    <CopyButton value={digest}>
      {({ copied, copy }) => (
        <Anchor
          component="button"
          type="button"
          size="xs"
          ff="monospace"
          onClick={copy}
          title={copied ? 'Copied' : `${digest} (click to copy)`}
          data-testid={testId}
        >
          {copied ? 'copied' : shortArtifactDigest(digest)}
        </Anchor>
      )}
    </CopyButton>
  );
}

export function ReviewArtifactDigestMeta({
  digest,
}: {
  digest: ReviewArtifactDigestView | null | undefined;
}) {
  if (!digest) return null;
  return (
    <Stack gap={2} data-testid="apps-review-artifact-digest">
      {digest.reviewed ? (
        <Group gap={4} wrap="nowrap">
          <Text size="xs" c="dimmed">
            Built output (reviewed):
          </Text>
          <DigestValue digest={digest.reviewed} testId="apps-review-artifact-reviewed" />
          {digest.reviewedSourceSha ? (
            <Text size="xs" c="dimmed" ff="monospace">
              from {digest.reviewedSourceSha.slice(0, 12)}
            </Text>
          ) : null}
        </Group>
      ) : null}
      {digest.approvedShadow ? (
        <Group gap={4} wrap="nowrap">
          <Text size="xs" c="dimmed">
            Approved output (recorded, not binding):
          </Text>
          <DigestValue digest={digest.approvedShadow} testId="apps-review-artifact-approved" />
        </Group>
      ) : null}
      {digest.shipped && digest.comparison ? (
        <Group gap={4} wrap="nowrap">
          <Text size="xs" c="dimmed">
            Review digest vs live digest:
          </Text>
          <Text
            size="xs"
            fw={digest.comparison === 'mismatch' ? 700 : undefined}
            c={digest.comparison === 'mismatch' ? 'red' : undefined}
            data-testid="apps-review-artifact-comparison"
            data-comparison={digest.comparison}
          >
            {ARTIFACT_COMPARISON_LABEL[digest.comparison]}
          </Text>
          <DigestValue digest={digest.shipped} testId="apps-review-artifact-shipped" />
        </Group>
      ) : null}
      {digest.nondeterministicBuild ? (
        <Alert
          color="yellow"
          variant="light"
          p="xs"
          icon={<IconAlertTriangle size={16} />}
          data-testid="apps-review-artifact-nondeterministic"
        >
          <Text size="xs">{ARTIFACT_NONDETERMINISTIC_WARNING}</Text>
        </Alert>
      ) : null}
    </Stack>
  );
}
