import { openDialog } from '~/components/Dialog/openDialog';
import type {
  RemixAppModalProps,
  RemixDraftModalProps,
} from '~/components/Image/Remix/RemixAppModal';

// Lazy: the Remix menu is on every image card, and most viewers never open an app.
export function openRemixAppModal(props: RemixAppModalProps) {
  openDialog(() => import('~/components/Image/Remix/RemixAppModal'), 'RemixAppModal', props);
}

/** An unsaved app, run in the browser over placeholder results: the Remix App Creator's preview. */
export function openRemixDraftModal(props: RemixDraftModalProps) {
  openDialog(() => import('~/components/Image/Remix/RemixAppModal'), 'RemixDraftModal', props);
}
