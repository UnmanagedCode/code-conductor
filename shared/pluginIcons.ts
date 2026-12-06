// The lucide icons a plugin's `frontend.icon` may name (docs/plugins/manifest.md → frontend.icon); the server validates against it, the web maps it to components.
export const PLUGIN_ICONS = [
  'alarm-clock', 'audio-lines', 'book-open', 'brain', 'chart-gantt', 'clipboard-check', 'cloud-upload', 'code-xml', 'file-diff',
  'git-branch', 'globe', 'map', 'message-square-code', 'network', 'package', 'puzzle', 'rocket', 'server', 'share-2',
  'square-kanban', 'square-terminal', 'target', 'wand-sparkles', 'workflow',
] as const;
export type PluginIconName = (typeof PLUGIN_ICONS)[number];
