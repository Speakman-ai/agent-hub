// @ts-nocheck
import { describe, it, expect, vi } from 'vitest';
vi.mock('lucide-react-native', () => {
  const stub = () => null;
  return {
    AlertCircle: stub,
    ArrowUpCircle: stub,
    Bug: stub,
    Check: stub,
    ClipboardCheck: stub,
    CheckCircle: stub,
    ChevronDown: stub,
    ChevronRight: stub,
    Circle: stub,
    SquareCheck: stub,
    Clock: stub,
    CloudUpload: stub,
    Radio: stub,
    Timer: stub,
    Eye: stub,
    FileText: stub,
    FlaskConical: stub,
    GitBranch: stub,
    GitCommitHorizontal: stub,
    GitCompare: stub,
    GitMerge: stub,
    GitPullRequest: stub,
    Hammer: stub,
    HelpCircle: stub,
    Info: stub,
    Loader2: stub,
    Menu: stub,
    MessageCircle: stub,
    Mic: stub,
    MinusCircle: stub,
    Network: stub,
    Paperclip: stub,
    Pause: stub,
    Play: stub,
    PlayCircle: stub,
    Redo2: stub,
    ScanEye: stub,
    Send: stub,
    Sparkles: stub,
    Square: stub,
    Ticket: stub,
    Video: stub,
    Film: stub,
    Search: stub,
    Wrench: stub,
    X: stub,
    XCircle: stub,
    Zap: stub,
    Palette: stub,
    FolderOpen: stub,
    ExternalLink: stub,
    Trash2: stub,
    Download: stub,
    Package: stub,
    Bell: stub,
    Settings: stub,
    FastForward: stub,
    Lightbulb: stub,
    ArrowLeft: stub,
    List: stub,
  };
});
import { APP_LUCIDE_ICONS, resolveAppLucideIcon } from './appIconLucide';
/** Ionicons names referenced by mobile UI (grep AppIcon name= / SessionStateIcon). */
const USED_ICON_NAMES = [
  'menu',
  'chevron-down',
  'chevron-forward',
  'arrow-redo-outline',
  'git-commit-outline',
  'document-text-outline',
  'close',
  'send',
  'git-branch-outline',
  'flash',
  'videocam',
  'film-outline',
  'search',
  'document-outline',
  'close-circle',
  'help-circle-outline',
  'alert-circle-outline',
  'alert-circle',
  'checkmark',
  'information-circle-outline',
  'information-circle',
  'git-pull-request-outline',
  'git-pull-request',
  'chatbubbles-outline',
  'construct-outline',
  'checkmark-circle',
  'remove-circle-outline',
  'ellipse-outline',
  'git-compare-outline',
  'flask-outline',
  'cloud-upload-outline',
  'bug-outline',
  'play-circle',
  'attach',
  'mic-outline',
  'stop',
  'chatbubble-ellipses-outline',
  'sync-outline',
  'eye-outline',
  'time-outline',
  'radio-outline',
  'arrow-up-circle-outline',
  'git-merge-outline',
  'git-network-outline',
  'hammer-outline',
  'sparkles-outline',
  'pricetag-outline',
  'ticket-outline',
  'chatbubble-outline',
  'color-palette-outline',
  'folder-open-outline',
  'open-outline',
  'trash-outline',
  'download-outline',
  'cube-outline',
  'archive-outline',
  'notifications-outline',
  'settings-outline',
  'play-forward-outline',
  'bulb-outline',
  'arrow-back-outline',
  'list-outline',
];
describe('resolveAppLucideIcon', () => {
  it('maps every icon name used in the mobile app', () => {
    for (const name of USED_ICON_NAMES) {
      expect(resolveAppLucideIcon(name), `missing mapping for ${name}`).not.toBeNull();
    }
  });
  it('exports a component for each mapped name', () => {
    for (const name of Object.keys(APP_LUCIDE_ICONS)) {
      expect(typeof APP_LUCIDE_ICONS[name]).toBe('function');
    }
  });
});

describe('AppIcon name literals in mobile source', () => {
  it('every literal <AppIcon name="..."> has a Lucide mapping', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const srcRoot = path.resolve(__dirname, '..');
    const unmapped: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.tsx?$/.test(entry.name) && !/\.test\./.test(entry.name)) {
          const source = fs.readFileSync(full, 'utf8');
          for (const m of source.matchAll(/<AppIcon\b[^>]*?\bname="([^"]+)"/gs)) {
            if (!resolveAppLucideIcon(m[1]))
              unmapped.push(`${m[1]} (${path.relative(srcRoot, full)})`);
          }
        }
      }
    };
    walk(srcRoot);
    expect(unmapped).toEqual([]);
  });
});
