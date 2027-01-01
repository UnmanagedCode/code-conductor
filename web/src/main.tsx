import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import '@/app/theme';
import { App } from './App';
import { startController } from '@/app/controller';
import { loadModels } from '@/app/models';
import { probeVoice } from '@/features/voice/store';
import { startViewedMarker } from '@/app/viewedMarker';
import { startNotifications } from '@/features/notifications';
import { startVoice } from '@/features/voice';
import { startPluginSessionBridge } from '@/features/views/pluginSession';
import { startPluginSessionWidth } from '@/features/views/pluginSessionWidth';
import { startPluginLinkHost } from '@/features/views/pluginLinkHost';
import { startResumeNotices } from '@/features/resume';
import { startTopics } from '@/features/topics';
import { startContextChips } from '@/features/composer/contextChipStore';
import { startViewportFollow } from '@/app/viewport';
import { startViewOnlyNotice } from '@/app/viewOnlyNotice';
import { loadCapabilities } from '@shared/capabilities';
import { readPageFocus } from '@/app/focus';
import { readPageEmbed, startHostChannel } from '@/app/hostChannel';
import { startFocusHost } from '@/app/focusHost';
import { startSidebarHost } from '@/features/sidebar/hostActive';
import { startProjectsScopeHost } from '@/features/sidebar/hostScope';
import { consumeOpenHash } from '@/features/links/bootHash';
import { startServerPlaces } from '@/features/servers/places';
import { startServerPage } from '@/features/servers/serverPage';
import { startServers } from '@/features/servers';
import { startEmbedLinkHost } from '@/features/links/embedLinkHost';

// Before the first render, so a page marked `?focus=<sid>` never paints a sidebar.
readPageFocus();
// The sidebar page a host frames (`?view=sidebar`): decided here too, so the first paint is already the right page.
readPageEmbed();
// Who keeps the page's place, and which cc the URL shows: before the first render and before anything reads the place.
startServerPlaces();
startServerPage();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

startViewOnlyNotice();
// Before consumeOpenHash, so a boot-hash link reaches a host that declared `hostOpens`.
startEmbedLinkHost();
// Before the controller can write a session anchor over an `#open/` hash a new tab was opened at.
consumeOpenHash();
void loadCapabilities();
startController();
void loadModels();
probeVoice();
startViewedMarker();
startNotifications();
startVoice();
startPluginSessionBridge();
startPluginSessionWidth();
startPluginLinkHost();
startResumeNotices();
startTopics();
startContextChips();
startViewportFollow();
startHostChannel();
startFocusHost();
startSidebarHost();
startProjectsScopeHost();
// After startHostChannel: a server page says it listens.
startServers();
