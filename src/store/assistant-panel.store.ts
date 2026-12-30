import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

/** Whether the CivBot chat is showing; shared so the support menu can open it. */
type State = { opened: boolean };

// Kept for the tab: a full page load (a tool that navigates, a reload) reopens the chat, which picks
// its conversation back up, instead of leaving the reply it was in closed behind the help button.
export const useAssistantPanelStore = create<State>()(
  persist((): State => ({ opened: false }), {
    name: 'civbot-panel',
    storage: createJSONStorage(() => sessionStorage),
  })
);

/** Whether the chat is docked as a full-height side panel instead of the popup: the user's choice. */
type DockState = { docked: boolean };

export const useAssistantDockStore = create<DockState>()(
  persist((): DockState => ({ docked: false }), {
    name: 'civbot-dock',
    storage: createJSONStorage(() => localStorage),
  })
);
