import { openDialog } from '~/components/Dialog/openDialog';
import type { RemixAppPickerProps } from '~/components/Image/Remix/RemixAppPicker';

// Apart from the app-modal opener in remix-app.ts: the picker opens app modals, so a shared file
// would import the picker back (docs/dev/import-cycles.md).
export function openRemixAppPicker(props: RemixAppPickerProps) {
  openDialog(() => import('~/components/Image/Remix/RemixAppPicker'), 'RemixAppPicker', props);
}
