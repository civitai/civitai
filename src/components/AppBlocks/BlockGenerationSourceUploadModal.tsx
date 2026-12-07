import {
  Alert,
  Badge,
  Button,
  FileInput,
  Group,
  Image,
  Loader,
  Modal,
  Stack,
  Text,
} from '@mantine/core';
import { IconAlertTriangle, IconBolt, IconCheck, IconUpload } from '@tabler/icons-react';
import { useEffect, useRef, useState } from 'react';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import { UnreadablePickAlert } from '~/components/ImageUpload/UnreadablePickAlert';
import { useSignInToUpload } from '~/components/Login/useSignInToUpload';
import { maxOrchestratorImageFileSize } from '~/server/common/constants';
import { IMAGE_MIME_TYPE } from '~/shared/constants/mime-types';
import { IMAGE_PREP_ERROR, ImagePrepError } from '~/shared/utils/canvas-utils';
import { reportUnreadablePick, snapshotPick } from '~/utils/unreadable-pick';
import { uploadGenerationSourceImage } from './generationSourceImageUpload';
import {
  toGenerationSource,
  type ScannedGenerationSource,
  type ScannedRowsPath,
} from './generationSourceScannedRows';

/**
 * App Blocks — the host modal behind PageBlockHost's `OPEN_IMAGE_UPLOAD` bridge
 * when a block requests `purpose: 'generationSource'`. Unlike the moderated
 * `display` path (BlockImageUploadModal), this uploads a PRIVATE generation
 * INPUT (an img2img source image), NOT a publicly-displayed image.
 *
 * It therefore reuses the SAME lightweight consumer-blob util civitai's own
 * generator uses for a source image (`uploadConsumerBlob`, see
 * `SourceImageUpload`): a presigned PUT to the orchestrator's consumer-blob
 * store. There is deliberately NO `createImage` / `ingestImage`, NO public-image
 * scan, NO SFW ceiling / flag gate, and NO `imageId` / `nsfwLevel` — the result
 * is only `{ url, width, height }`. Platform safety is preserved because the
 * ORCHESTRATOR auto-scans the generation OUTPUT, exactly as it does for the
 * generator's own img2img sources.
 *
 * The blob resolves to an `https://orchestration…civitai.com` URL whose hostname
 * ends in `.civitai.com`, so the returned url passes the img2img
 * `blockSourceImageSchema` host allowlist (workflow.schema) unchanged — no
 * loosening of that allowlist is required.
 *
 * SCANNED ROWS. While `app-block-source-scanned-rows` is on, the generation gate refuses
 * that blob for an app, so (given `scannedRows`) the modal has the server copy it into a
 * PRIVATE, scanned `Image` row and resolves THAT row's url plus `imageId` and `ready`
 * (`toGenerationSource`). Off, it resolves the blob as above; with the flag unreadable, the
 * copy is asked for anyway and the blob is the answer only when the copy is refused.
 */

/** The blob as uploaded, or (scanned rows on) the private scanned row it was copied into. */
export type BlockSourceImageInfo =
  | { url: string; width: number; height: number }
  | ScannedGenerationSource;

type UploadStatus = 'idle' | 'uploading' | 'ready' | 'error';

export default function BlockGenerationSourceUploadModal({
  onResolved,
  scannedRows,
}: {
  /** Called ONCE with the source projection when the consumer blob lands. */
  onResolved: (result: BlockSourceImageInfo) => void;
  /** The scanned-row path (`toGenerationSource`); absent → the blob, as before. */
  scannedRows?: ScannedRowsPath | null;
}) {
  const dialog = useDialogContext();
  const [status, setStatus] = useState<UploadStatus>('idle');
  const [message, setMessage] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [unreadablePick, setUnreadablePick] = useState(false);
  const { requireSignIn } = useSignInToUpload();

  // Guard against a resolved upload landing after the modal closes (it stays mounted through its
  // exit transition) or a new upload supersedes it (epoch bump); clean up the preview on unmount.
  const epochRef = useRef(0);
  const objectUrlRef = useRef<string | null>(null);
  useEffect(() => {
    if (!dialog.opened) return;
    return () => {
      // eslint-disable-next-line react-hooks/exhaustive-deps -- the live epoch counter, not a DOM node
      epochRef.current++;
    };
  }, [dialog.opened]);
  useEffect(() => {
    return () => {
      if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
    };
  }, []);

  function showPreview(file: File | null) {
    if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
    objectUrlRef.current = file ? URL.createObjectURL(file) : null;
    setPreviewUrl(objectUrlRef.current);
  }

  async function handleFile(picked: File | null) {
    if (!picked || requireSignIn()) return;
    const epoch = ++epochRef.current;
    setMessage(null);
    setUnreadablePick(false);
    setStatus('uploading');

    // A photo-picker File can be unreadable, or turn unreadable after its first read (#5746), so
    // every stage, the preview included, reads an in-memory copy taken now.
    const { file, error } = await snapshotPick(picked, { maxBytes: maxOrchestratorImageFileSize });
    if (epoch !== epochRef.current) return;
    if (error) {
      reportUnreadablePick(picked, 'app-block-source-upload');
      showPreview(null);
      setStatus('idle');
      setUnreadablePick(true);
      return;
    }
    showPreview(file);

    // Images only — matches the FileInput `accept` and the img2img source
    // contract. uploadConsumerBlob would also accept video/mp4|webm, but a video
    // can't be an img2img source (getImageDimensions would fail downstream), so
    // reject it here with a clear message instead of a confusing error later.
    if (!file.type.startsWith('image/')) {
      setStatus('error');
      setMessage('Please choose an image file (PNG, JPEG or WebP).');
      return;
    }

    try {
      // The upload itself: a consumer blob, no createImage here.
      const uploaded = await uploadGenerationSourceImage(file, () => epoch === epochRef.current);
      if (!uploaded || epoch !== epochRef.current) return;
      const { url, width, height } = uploaded;
      // Scanned rows on: the server's private scanned copy of that blob instead.
      const source = await toGenerationSource(
        { url, width, height },
        scannedRows,
        () => epoch === epochRef.current
      );
      if (!source || epoch !== epochRef.current) return;
      setStatus('ready');
      setMessage(null);
      onResolved(source);
      dialog.onClose();
    } catch (err) {
      if (epoch !== epochRef.current) return;
      setStatus('error');
      setMessage(err instanceof ImagePrepError ? IMAGE_PREP_ERROR : (err as Error).message);
    }
  }

  const busy = status === 'uploading';

  return (
    <Modal {...dialog} withCloseButton title="Upload a source image">
      <Stack gap="md">
        <Alert color="blue" variant="light" icon={<IconBolt size={16} />}>
          <Text size="sm">
            This image is a <strong>private generation input</strong> — it isn&apos;t published.
            Upload a PNG, JPEG or WebP.
          </Text>
        </Alert>

        {previewUrl && (
          <Image
            src={previewUrl}
            radius="sm"
            fit="contain"
            mah={220}
            alt="source image preview"
            data-testid="block-generation-source-preview"
          />
        )}

        <Group gap={8}>
          <StatusBadge status={status} />
        </Group>

        <FileInput
          label="Source image"
          placeholder="Select an image"
          accept={IMAGE_MIME_TYPE.join(',')}
          clearable
          disabled={busy}
          leftSection={<IconUpload size={16} />}
          value={null}
          onChange={(f: File | null) => void handleFile(f)}
          data-testid="block-generation-source-file-input"
        />

        {unreadablePick && (
          <UnreadablePickAlert
            accept={IMAGE_MIME_TYPE}
            disabled={busy}
            onFiles={([file]) => void handleFile(file)}
          />
        )}

        {message && (
          <Text size="xs" c={status === 'error' ? 'red' : 'dimmed'}>
            {message}
          </Text>
        )}

        <Group justify="flex-end" gap="xs">
          <Button size="xs" variant="default" onClick={dialog.onClose} disabled={busy}>
            Cancel
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function StatusBadge({ status }: { status: UploadStatus }) {
  switch (status) {
    case 'uploading':
      return (
        <Badge size="xs" color="blue" leftSection={<Loader size={10} color="blue" />}>
          uploading…
        </Badge>
      );
    case 'ready':
      return (
        <Badge size="xs" color="green" leftSection={<IconCheck size={10} />}>
          ready
        </Badge>
      );
    case 'error':
      return (
        <Badge size="xs" color="red" leftSection={<IconAlertTriangle size={10} />}>
          error
        </Badge>
      );
    default:
      return (
        <Text size="xs" c="dimmed">
          no image selected
        </Text>
      );
  }
}
// CONTROL C3: touched to exercise the colocated-browser guard's cap.
