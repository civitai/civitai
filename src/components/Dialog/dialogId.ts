import { createContext, useContext } from 'react';
import type { Dialog } from '~/components/Dialog/dialogStore';
import { selectTopDialogId, useDialogStore } from '~/components/Dialog/dialogStore';

/**
 * The store id of the dialog a component is rendered in (`undefined` outside one).
 *
 * 🔴 A SEPARATE CONTEXT, NOT A FIELD ON `DialogContext`. Most dialogs spread
 * `useDialogContext()` straight into Mantine's `<Modal>`, which forwards unknown props
 * to the DOM — an id there would land as a stray attribute on every modal.
 */
export const DialogIdContext = createContext<Dialog['id'] | undefined>(undefined);

/** A closing copy's id: a dialog reopened under the same id while this one exits is a different layer. */
export const CLOSING_DIALOG_ID = Symbol('closing dialog');
export const useDialogId = () => useContext(DialogIdContext);

/** True when nothing covers the caller's layer: its dialog is on top, or (outside a dialog) none is open. */
export function useIsFrontLayer() {
  const id = useDialogId();
  return useDialogStore((store) => selectTopDialogId(store) === id);
}
