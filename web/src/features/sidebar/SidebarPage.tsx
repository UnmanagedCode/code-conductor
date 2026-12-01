// The page a host frames with `?view=sidebar` (docs/embedding.md): cc's sidebar filling the frame, and nothing else.
import { ErrorBoundary, RegionFallback } from '@/ui/ErrorBoundary';
import { useHostViews } from '@/state/embed';
import { useCatalogRead } from '@/features/views/useCatalogRead';
import { AppSidebar } from './AppSidebar';

/** Reads the plugin catalog only when the page offers full-page destinations: the app switcher lists the plugins' entries. */
function CatalogRead() {
  useCatalogRead();
  return null;
}

export function SidebarPage() {
  const hostViews = useHostViews();
  return (
    <div className="min-w-0 flex-1">
      {hostViews && <CatalogRead />}
      <ErrorBoundary fallback={(error, reset) => <RegionFallback region="sidebar" error={error} onRetry={reset} className="w-full flex-none bg-sidebar" />}>
        <AppSidebar />
      </ErrorBoundary>
    </div>
  );
}
