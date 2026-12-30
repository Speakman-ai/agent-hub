/**
 * Native (iOS/Android) icon mapping for `HubIcon`.
 *
 * Lucide SVG icons render on Expo web but are unreliable on device when
 * `react-native-svg` is not linked into the running binary (common in Expo Go
 * after adding lucide-react-native, or dev clients built before the dep).
 * Feather / MaterialCommunityIcons from `@expo/vector-icons` are font glyphs —
 * same stroke aesthetic as Lucide, always visible on native.
 *
 * @typedef {{ family: 'feather' | 'material', name: string }} NativeIconRef
 */
/** @type {Record<string, NativeIconRef>} */
export const HUB_NATIVE_ICONS: Record<string, any> = {
  Activity: { family: 'feather', name: 'activity' },
  ArrowUpRight: { family: 'feather', name: 'arrow-up-right' },
  BarChart3: { family: 'feather', name: 'bar-chart-2' },
  BookOpen: { family: 'feather', name: 'book-open' },
  Bot: { family: 'material', name: 'robot' },
  CalendarDays: { family: 'feather', name: 'calendar' },
  Check: { family: 'feather', name: 'check' },
  Circle: { family: 'feather', name: 'circle' },
  CircleCheck: { family: 'feather', name: 'check-circle' },
  ClipboardCheck: { family: 'material', name: 'assignment-turned-in' },
  FileSpreadsheet: { family: 'material', name: 'file-table' },
  HardDrive: { family: 'feather', name: 'hard-drive' },
  ChevronDown: { family: 'feather', name: 'chevron-down' },
  ChevronRight: { family: 'feather', name: 'chevron-right' },
  ChevronUp: { family: 'feather', name: 'chevron-up' },
  Clock: { family: 'feather', name: 'clock' },
  Cloud: { family: 'feather', name: 'cloud' },
  DollarSign: { family: 'feather', name: 'dollar-sign' },
  GitBranch: { family: 'feather', name: 'git-branch' },
  GitPullRequest: { family: 'feather', name: 'git-pull-request' },
  KeyRound: { family: 'feather', name: 'key' },
  LayoutGrid: { family: 'feather', name: 'grid' },
  LifeBuoy: { family: 'feather', name: 'life-buoy' },
  Link2: { family: 'feather', name: 'link-2' },
  Lock: { family: 'feather', name: 'lock' },
  Mail: { family: 'feather', name: 'mail' },
  MessageSquare: { family: 'feather', name: 'message-square' },
  MonitorPlay: { family: 'material', name: 'play-box-outline' },
  List: { family: 'feather', name: 'list' },
  ListOrdered: { family: 'material', name: 'format-list-numbered' },
  ListTodo: { family: 'material', name: 'format-list-checks' },
  Palette: { family: 'material', name: 'palette' },
  Pencil: { family: 'feather', name: 'edit-2' },
  Play: { family: 'feather', name: 'play' },
  Plus: { family: 'feather', name: 'plus' },
  Puzzle: { family: 'material', name: 'puzzle' },
  RefreshCw: { family: 'feather', name: 'refresh-cw' },
  Rocket: { family: 'material', name: 'rocket-launch' },
  ScanEye: { family: 'feather', name: 'eye' },
  ScrollText: { family: 'material', name: 'script-text-outline' },
  Search: { family: 'feather', name: 'search' },
  Server: { family: 'feather', name: 'server' },
  Settings: { family: 'feather', name: 'settings' },
  ShieldAlert: { family: 'material', name: 'shield-alert' },
  Siren: { family: 'material', name: 'alarm-light-outline' },
  Sparkles: { family: 'material', name: 'creation' },
  StickyNote: { family: 'feather', name: 'file-text' },
  Target: { family: 'feather', name: 'target' },
  Terminal: { family: 'feather', name: 'terminal' },
  Trash2: { family: 'feather', name: 'trash-2' },
  Users: { family: 'feather', name: 'users' },
  X: { family: 'feather', name: 'x' },
};
/**
 * Lucide renamed `BarChart3` → `ChartColumn` in v1.x; keep the web-facing
 * name as an alias for menu entries and dashboard rows.
 *
 * @param {string} name
 * @returns {string}
 */
export function resolveLucideIconName(name: any) {
  if (name === 'BarChart3') return 'ChartColumn';
  return name;
}
/** @param {string} name */
export function resolveNativeIcon(name: any) {
  return HUB_NATIVE_ICONS[name] || null;
}
