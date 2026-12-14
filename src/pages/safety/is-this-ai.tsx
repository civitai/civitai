import { Alert, Container, Loader, Paper, Stack, Text, Title } from '@mantine/core';
import { Dropzone } from '@mantine/dropzone';
import { useEffect, useState } from 'react';
import { Meta } from '~/components/Meta/Meta';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import type { ContentCredentialsResult } from '~/server/services/content-credentials.service';
import type { WatermarkCheckStatus } from '~/server/services/is-this-ai-watermark.service';
import { isThisAiFootnote, WATERMARK_COVERAGE_NOTE, WATERMARK_LEAD } from '~/utils/is-this-ai-copy';
import { uploadConsumerBlob } from '~/utils/consumer-blob-upload';
import { trpc } from '~/utils/trpc';

// Extensions too: browsers often report HEIC files with an empty MIME type.
const IMAGE_ACCEPT = {
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/png': ['.png'],
  'image/webp': ['.webp'],
  'image/avif': ['.avif'],
  'image/heic': ['.heic', '.heif'],
};
const MARK_ACCEPT = { 'video/mp4': ['.mp4'], 'audio/mpeg': ['.mp3'] };
const MB = 1024 * 1024;
const C2PA_MAX_BYTES = 10 * MB;
// What the watermark check takes, by type: the orchestrator's upload cap is 64 MB.
const MARK_MAX_BYTES: Record<string, number> = {
  'image/jpeg': 20 * MB,
  'image/png': 20 * MB,
  'image/webp': 20 * MB,
  'audio/mpeg': 20 * MB,
  'video/mp4': 64 * MB,
};
const REFUSED = "We can't check this file.";
// Browsers can report an empty type; the dropzone accepted the file by its extension.
const TYPE_BY_EXTENSION: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  mp4: 'video/mp4',
  mp3: 'audio/mpeg',
};
const fileType = (file: File) =>
  file.type || TYPE_BY_EXTENSION[file.name.split('.').pop()?.toLowerCase() ?? ''] || '';
// Fast while a check usually finishes, then slower: a queued free job waits minutes.
const POLL_MS = 3_000;
const SLOW_POLL_MS = 10_000;
const SLOW_POLL_AFTER_MS = 30_000;
// The orchestrator expires a free job still queued after 10 minutes.
const POLL_FOR_MS = 12 * 60 * 1000;

type C2paState =
  | { status: 'skipped' }
  | { status: 'checking' }
  | { status: 'done'; result: ContentCredentialsResult }
  | { status: 'error'; message: string };

type MarkState =
  | { status: 'off' }
  | { status: 'uploading' }
  | { status: 'checking'; checkId: string; since: number }
  | { status: 'error'; message: string };

export default function IsThisAiPage() {
  const currentUser = useCurrentUser();
  const features = useFeatureFlags();
  const markEnabled = !!currentUser && !!features.isThisAiWatermark;
  const [c2pa, setC2pa] = useState<C2paState | null>(null);
  const [mark, setMark] = useState<MarkState>({ status: 'off' });
  const startMark = trpc.isThisAi.checkWatermark.useMutation();
  const checkId = mark.status === 'checking' ? mark.checkId : undefined;
  // Polling stops at POLL_FOR_MS without a render of its own, so the timeout sets state.
  const [expiredCheckId, setExpiredCheckId] = useState<string>();
  useEffect(() => {
    if (!checkId) return;
    const timer = setTimeout(() => setExpiredCheckId(checkId), POLL_FOR_MS);
    return () => clearTimeout(timer);
  }, [checkId]);
  const markStatus = trpc.isThisAi.watermarkStatus.useQuery(
    { checkId: checkId ?? '' },
    {
      enabled: !!checkId,
      refetchInterval: (query) =>
        query.state.data?.status === 'pending' &&
        !query.state.error &&
        mark.status === 'checking' &&
        Date.now() - mark.since < POLL_FOR_MS
          ? Date.now() - mark.since < SLOW_POLL_AFTER_MS
            ? POLL_MS
            : SLOW_POLL_MS
          : false,
      gcTime: 0,
      staleTime: 0,
    }
  );

  async function checkCredentials(file: File) {
    setC2pa({ status: 'checking' });
    try {
      const res = await fetch('/api/v1/verify', { method: 'POST', body: file });
      const body = await res.json().catch(() => ({}));
      if (res.ok) return setC2pa({ status: 'done', result: body });
      const message =
        res.status === 413
          ? 'That file is over 10 MB.'
          : body.error ?? 'Something went wrong. Try again.';
      setC2pa({ status: 'error', message });
    } catch {
      setC2pa({ status: 'error', message: 'Something went wrong. Try again.' });
    }
  }

  async function checkMark(file: File, type: string) {
    setMark({ status: 'uploading' });
    try {
      // The upload declares the file's own type, which must not be empty.
      const blob = await uploadConsumerBlob(
        file.type ? file : new File([file], file.name, { type })
      );
      if (!blob.url) throw new Error();
      const { checkId } = await startMark.mutateAsync({ uploadUrl: blob.url });
      setMark({ status: 'checking', checkId, since: Date.now() });
    } catch (error) {
      // Upload errors can carry the orchestrator's reason for refusing a file; none is shown. Only
      // our own rate limit, which says nothing about the file, gets its own line.
      const rateLimited =
        (error as { data?: { code?: string } } | undefined)?.data?.code === 'TOO_MANY_REQUESTS';
      setMark({
        status: 'error',
        message: rateLimited ? 'Too many checks. Try again in a few minutes.' : REFUSED,
      });
    }
  }

  function check(file: File) {
    const type = fileType(file);
    const isImage = type in IMAGE_ACCEPT || /\.(heic|heif)$/i.test(file.name);
    const markLimit = MARK_MAX_BYTES[type];
    if (isImage && file.size <= C2PA_MAX_BYTES) void checkCredentials(file);
    // Nothing else would answer an AVIF or HEIC file over the Content Credentials cap.
    else if (isImage && !(markEnabled && markLimit))
      setC2pa({ status: 'error', message: 'That file is over 10 MB.' });
    else setC2pa({ status: 'skipped' });
    if (markEnabled && markLimit && file.size <= markLimit) void checkMark(file, type);
    else if (markEnabled && markLimit)
      setMark({ status: 'error', message: 'That file is too large.' });
    else setMark({ status: 'off' });
  }

  const markResult: WatermarkCheckStatus | undefined =
    mark.status === 'checking' ? markStatus.data : undefined;
  const timedOut =
    mark.status === 'checking' &&
    expiredCheckId === mark.checkId &&
    (!markResult || markResult.status === 'pending');
  // Polling stops once a status read errors (after the query retry policy), so it ends the check.
  const pollFailed = mark.status === 'checking' && !!markStatus.error;
  const markBusy =
    mark.status === 'uploading' ||
    (mark.status === 'checking' &&
      !timedOut &&
      !pollFailed &&
      (!markResult || markResult.status === 'pending'));

  return (
    <>
      <Meta
        title="Is this AI? Check a file for AI labels | Civitai"
        description="See whether a file carries the Civitai watermark or Content Credentials (C2PA) that say how it was made."
        canonical="/safety/is-this-ai"
      />
      <Container size="sm" className="py-8">
        <Stack gap="md">
          <Title order={1}>Is this AI? Check a file for AI labels</Title>
          <Text>
            This checks for two labels: the invisible watermark we add to files made with the Civitai
            generator, and Content Credentials that many AI tools attach. It can&apos;t tell whether a file
            with no label is AI.
          </Text>
          <Text>
            Drop an image to read its Content Credentials (the C2PA standard): a signed label that
            records how a file was made.
            {markEnabled
              ? ` ${WATERMARK_LEAD}`
              : " We check the image and discard it; we don't keep it."}
          </Text>
          <Dropzone
            onDrop={([file]) => file && check(file)}
            onReject={() =>
              setC2pa({
                status: 'error',
                message: markEnabled
                  ? 'Use an image or MP3 up to 20 MB, or an MP4 up to 64 MB.'
                  : 'Use a JPEG, PNG, WebP, AVIF or HEIC image up to 10 MB.',
              })
            }
            accept={markEnabled ? { ...IMAGE_ACCEPT, ...MARK_ACCEPT } : IMAGE_ACCEPT}
            maxSize={markEnabled ? MARK_MAX_BYTES['video/mp4'] : C2PA_MAX_BYTES}
            multiple={false}
            loading={c2pa?.status === 'checking' || markBusy}
          >
            <Text ta="center" py="xl">
              {markEnabled
                ? 'Drop an image, MP4 or MP3 here, or click to choose one'
                : 'Drop an image here, or click to choose one (up to 10 MB)'}
            </Text>
          </Dropzone>
          {(c2pa?.status === 'checking' || markBusy) && <Loader size="sm" />}
          {markBusy && mark.status === 'checking' && Date.now() - mark.since > 30_000 && (
            <Text size="sm" c="dimmed">
              Still in the queue for the watermark check. This can take a few minutes.
            </Text>
          )}
          {c2pa?.status === 'error' && <Alert color="red">{c2pa.message}</Alert>}
          {c2pa?.status === 'done' && <Result result={c2pa.result} />}
          {markEnabled && (
            <MarkResult
              mark={mark}
              result={markResult}
              timedOut={timedOut}
              pollFailed={pollFailed}
              credentials={c2pa?.status === 'done' ? c2pa.result.credentials : undefined}
              c2paSettled={
                c2pa?.status === 'done' || c2pa?.status === 'skipped' || c2pa?.status === 'error'
              }
            />
          )}
          <Text size="sm" c="dimmed">
            {isThisAiFootnote({
              signedIn: !!currentUser,
              watermarkFlag: !!features.isThisAiWatermark,
            })}
          </Text>
          {features.isThisAiWatermark &&
            WATERMARK_COVERAGE_NOTE.map((paragraph) => (
              <Text key={paragraph} size="sm" c="dimmed">
                {paragraph}
              </Text>
            ))}
        </Stack>
      </Container>
    </>
  );
}

function MarkResult({
  mark,
  result,
  timedOut,
  pollFailed,
  credentials,
  c2paSettled,
}: {
  mark: MarkState;
  result: WatermarkCheckStatus | undefined;
  timedOut: boolean;
  pollFailed: boolean;
  credentials: ContentCredentialsResult['credentials'] | undefined;
  c2paSettled: boolean;
}) {
  if (mark.status === 'error') return <Alert color="red">{mark.message}</Alert>;
  if (pollFailed)
    return (
      <Alert color="yellow">
        We couldn&apos;t finish the watermark check. Upload the file again to retry.
      </Alert>
    );
  if (timedOut)
    return <Alert color="yellow">The watermark check is taking too long. Try again later.</Alert>;
  if (!result || result.status === 'pending') return null;
  switch (result.status) {
    case 'cannot_check':
      return <Alert color="red">{REFUSED}</Alert>;
    case 'quota':
      return <Alert color="yellow">You&apos;ve used today&apos;s watermark checks.</Alert>;
    case 'done':
      if (result.found)
        return (
          <Alert color="green" title="Civitai-made">
            Our invisible watermark is in this file: it was made on Civitai.
          </Alert>
        );
      if (!c2paSettled || credentials === 'valid' || credentials === 'invalid') return null;
      return (
        <Alert color="gray" title="Unknown">
          {credentials
            ? 'No Content Credentials and no Civitai watermark.'
            : 'No Civitai watermark.'}{' '}
          That doesn&apos;t tell us whether it&apos;s AI.
        </Alert>
      );
  }
}

function Result({ result }: { result: ContentCredentialsResult }) {
  if (result.credentials === 'none')
    return (
      <Alert color="gray" title="No Content Credentials found">
        This file has no C2PA label, so we can&apos;t tell from it how it was made.
      </Alert>
    );
  if (result.credentials === 'unreadable')
    return (
      <Alert color="yellow" title="Content Credentials we couldn't read">
        This file has a C2PA label, but it is damaged or in a form we can&apos;t read.
      </Alert>
    );

  const { signer, generator, aiGenerated } = result;
  return (
    <Paper withBorder p="md">
      <Stack gap="xs">
        <Text fw={600}>
          {result.credentials === 'valid'
            ? 'Content Credentials found, and the file is unchanged since it was signed.'
            : "Content Credentials found, but they don't check out: the file was changed after signing, or the signature itself isn't valid."}
        </Text>
        <Text size="sm">Says it was made with AI: {aiGenerated ? 'yes' : 'not stated'}</Text>
        {generator && <Text size="sm">Made with: {generator}</Text>}
        {(signer.commonName || signer.issuer) && (
          <Text size="sm">
            Signed by:{' '}
            {[signer.commonName, signer.issuer].filter(Boolean).join(', certificate from ')}
          </Text>
        )}
        <Text size="xs" c="dimmed">
          A signer&apos;s name is part of what was signed, not proof of who signed it.
        </Text>
      </Stack>
    </Paper>
  );
}
