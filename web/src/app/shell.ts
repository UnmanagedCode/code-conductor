// What the page holds around this cc's own views. Whoever draws it provides it around
// them (features/servers/ServerShell.tsx); without a provider there is nothing.
import * as React from 'react';

export interface Shell {
  /** Width taken to the left of the sidebar, in px. */
  leftInset: number;
  /** What the phone menu holds beside the sidebar, and how much waits on the user there; null: nothing. */
  menuBar: { waiting: number } | null;
}

export const ShellContext = React.createContext<Shell>({ leftInset: 0, menuBar: null });
export const useShell = (): Shell => React.useContext(ShellContext);
