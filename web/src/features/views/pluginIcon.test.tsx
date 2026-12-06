// A plugin's `icon` (the catalog row field) as a lucide component: every name the manifest allow-list accepts, and the generic plug for anything else.
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { PLUGIN_ICONS } from '@shared/pluginIcons';
import * as pluginIcon from './PluginIcon';

const svgClass = (icon: string | null | undefined) => render(<pluginIcon.PluginIcon icon={icon} />).container.querySelector('svg')!.getAttribute('class');

// Hand-typed: deriving the list from PLUGIN_ICONS would pass against any catalog.
const APPROVED = [
  'alarm-clock', 'audio-lines', 'book-open', 'brain', 'chart-gantt', 'clipboard-check', 'cloud-upload', 'code-xml', 'file-diff',
  'git-branch', 'globe', 'map', 'message-square-code', 'network', 'package', 'puzzle', 'rocket', 'server', 'share-2',
  'square-kanban', 'square-terminal', 'target', 'wand-sparkles', 'workflow',
];

describe('PluginIcon', () => {
  it('has exactly the approved icon names, each its own icon and none the plug', () => {
    // Invariant: I8
    expect([...PLUGIN_ICONS].sort()).toEqual([...APPROVED].sort());
    const classes = APPROVED.map(svgClass);
    for (const c of classes) expect(c).not.toContain('lucide-plug');
    expect(new Set(classes).size).toBe(APPROVED.length);
  });

  // Pins: each allow-listed name renders its own lucide icon (the lucide class is the icon's only DOM signature).
  for (const name of PLUGIN_ICONS) {
    it(`renders ${name}`, () => {
      // Invariant: I8
      expect(svgClass(name)).toContain(`lucide-${name}`);
    });
  }

  // Pins: no icon, or a name outside the allow-list (including an Object.prototype key), shows the generic plug.
  it('falls back to the plug', () => {
    // Invariant: I9
    for (const icon of [null, undefined, 'kanban', 'constructor', 'rocket-ship']) expect(svgClass(icon)).toContain('lucide-plug');
  });
});
