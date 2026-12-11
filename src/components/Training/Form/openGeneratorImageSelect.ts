import { openDialog } from '~/components/Dialog/openDialog';
import type {
  ImageSelectModalProps,
  SelectedImage,
} from '~/components/Training/Form/ImageSelectModal';

type GeneratorImageSelectOptions = Pick<
  ImageSelectModalProps,
  'title' | 'outputUse' | 'single' | 'confirmLabel'
> & {
  onSelect: (images: SelectedImage[]) => void;
};

/** Opens the image picker on the user's generated images, without videos. */
export function openGeneratorImageSelect({
  title,
  outputUse = 'post',
  single,
  confirmLabel,
  onSelect,
}: GeneratorImageSelectOptions) {
  openDialog(() => import('~/components/Training/Form/ImageSelectModal'), {
    title,
    selectSource: 'generation',
    videoAllowed: false,
    importedUrls: [],
    outputUse,
    single,
    confirmLabel,
    onSelect,
  });
}
