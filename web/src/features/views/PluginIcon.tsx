import { AlarmClockIcon, AudioLinesIcon, BookOpenIcon, BrainIcon, ChartGanttIcon, ClipboardCheckIcon, CloudUploadIcon, CodeXmlIcon, FileDiffIcon, GitBranchIcon, GlobeIcon, MapIcon, MessageSquareCodeIcon, NetworkIcon, PackageIcon, PlugIcon, PuzzleIcon, RocketIcon, ServerIcon, Share2Icon, SquareKanbanIcon, SquareTerminalIcon, TargetIcon, WandSparklesIcon, WorkflowIcon, type LucideIcon } from 'lucide-react';
import type { PluginIconName } from '@shared/pluginIcons';

const ICONS: Record<PluginIconName, LucideIcon> = {
  'alarm-clock': AlarmClockIcon,
  'audio-lines': AudioLinesIcon,
  'book-open': BookOpenIcon,
  brain: BrainIcon,
  'chart-gantt': ChartGanttIcon,
  'clipboard-check': ClipboardCheckIcon,
  'cloud-upload': CloudUploadIcon,
  'code-xml': CodeXmlIcon,
  'file-diff': FileDiffIcon,
  'git-branch': GitBranchIcon,
  globe: GlobeIcon,
  map: MapIcon,
  'message-square-code': MessageSquareCodeIcon,
  network: NetworkIcon,
  package: PackageIcon,
  puzzle: PuzzleIcon,
  rocket: RocketIcon,
  server: ServerIcon,
  'share-2': Share2Icon,
  'square-kanban': SquareKanbanIcon,
  'square-terminal': SquareTerminalIcon,
  target: TargetIcon,
  'wand-sparkles': WandSparklesIcon,
  workflow: WorkflowIcon,
};

/** A plugin's `icon` (the row field), else the generic plug. */
export function PluginIcon({ icon }: { icon?: string | null }) {
  const Icon = icon && Object.hasOwn(ICONS, icon) ? ICONS[icon as PluginIconName] : PlugIcon;
  return <Icon />;
}
