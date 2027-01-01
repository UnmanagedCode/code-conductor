import * as React from 'react';

/** What a Settings section can reach of the view around it. */
export type SettingsHost = {
  /** The element that scrolls the section. */
  scroller: React.RefObject<HTMLElement | null>;
  /** Set by a section while it shows one item in place of its list: what Escape, Back and the section's own link do first. */
  back: React.RefObject<(() => void) | null>;
};

const SettingsHostContext = React.createContext<SettingsHost>({ scroller: { current: null }, back: { current: null } });
export const SettingsHostProvider = SettingsHostContext.Provider;
export const useSettingsHost = (): SettingsHost => React.useContext(SettingsHostContext);
