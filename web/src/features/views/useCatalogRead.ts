import * as React from 'react';
import { useSignal } from '@/state/createStore';
import { pluginsChangedSignal, pluginsChangeStore } from '@/features/settings/pluginsSignal';
import { pluginFrames, refreshCatalog } from './plugins';

/** Reads the plugin catalog on mount and after each Settings → Plugins action, which also evicts stale resident frames. Mounted by the plugin column (PluginView) and by the sidebar page, which has no column. */
export function useCatalogRead(): void {
  const pluginsRev = useSignal(pluginsChangedSignal);
  React.useEffect(() => {
    void refreshCatalog();
    if (pluginsRev !== 0) void pluginFrames.reconcile(pluginsChangeStore.get().lastChange);
  }, [pluginsRev]);
}
