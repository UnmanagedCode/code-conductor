import { useSyncExternalStore } from 'react';
import { focusState, subscribeFocus } from '@shared/focus';

const inFocusMode = (): boolean => focusState() !== null;

/** Whether this client is in focus mode: the server put it there (a headless run or a `--replay`) or the page's URL carries `?focus=<sid>`: no sidebar, one session. */
export const useFocusMode = (): boolean => useSyncExternalStore(subscribeFocus, inFocusMode, inFocusMode);

/** Whether the shell renders no sidebar (neither the desktop column nor the drawer): in focus mode. App.tsx's sidebar gate and the session width override (app/sessionWidth.ts) both read it. */
export const isSidebarless = inFocusMode;
export const subscribeSidebarless = subscribeFocus;
export const useSidebarless = (): boolean => useSyncExternalStore(subscribeSidebarless, isSidebarless, isSidebarless);
