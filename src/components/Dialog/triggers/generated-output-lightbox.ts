import { openDialog } from '~/components/Dialog/openDialog';

// Callers pass this to GeneratedOutput as onOpen; GeneratedOutput can't import it, since the
// lightbox renders GeneratedOutput (docs/dev/import-cycles.md).
export function openGeneratedOutputLightbox(image: { id: string; workflow: { id: string } }) {
  openDialog(
    () => import('~/components/ImageGeneration/GeneratedOutputLightbox'),
    { imageId: image.id, workflowId: image.workflow.id },
    { id: 'generated-image' }
  );
}
