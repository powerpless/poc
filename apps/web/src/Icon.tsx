// One consistent outline icon set — lucide-react (tree-shaken: only the icons listed here end up in the bundle).
// Icons use currentColor, so they follow the text colour in both themes.
import type { CSSProperties } from 'react';
import {
  Activity,
  BookOpen,
  Check,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  CircleCheck,
  Code,
  Download,
  ExternalLink,
  FolderOpen,
  GripVertical,
  Hourglass,
  Info,
  LogOut,
  Menu,
  Monitor,
  Moon,
  Music,
  PanelLeft,
  Pause,
  Play,
  Plus,
  Power,
  RotateCw,
  SlidersHorizontal,
  Sun,
  Trash2,
  Upload,
  Volume2,
  Workflow,
  Wrench,
  X,
  type LucideIcon,
} from 'lucide-react';

const ICONS = {
  activity: Activity,
  wrench: Wrench,
  workflow: Workflow,
  book: BookOpen,
  sliders: SlidersHorizontal,
  logout: LogOut,
  plus: Plus,
  play: Play,
  pause: Pause,
  x: X,
  up: ChevronUp,
  down: ChevronDown,
  trash: Trash2,
  download: Download,
  upload: Upload,
  volume: Volume2,
  music: Music,
  check: Check,
  hourglass: Hourglass,
  sun: Sun,
  moon: Moon,
  monitor: Monitor,
  grip: GripVertical,
  panel: PanelLeft,
  menu: Menu,
  external: ExternalLink,
  folder: FolderOpen,
  refresh: RotateCw,
  code: Code,
  power: Power,
  info: Info,
  alert: CircleAlert,
  ok: CircleCheck,
} satisfies Record<string, LucideIcon>;

export type IconName = keyof typeof ICONS;

export function Icon({ name, size = 16, className = '', style }: { name: IconName; size?: number; className?: string; style?: CSSProperties }) {
  const C = ICONS[name];
  const filled = name === 'play' || name === 'pause';
  return <C className={`icon ${className}`} size={size} strokeWidth={2} fill={filled ? 'currentColor' : 'none'} aria-hidden="true" focusable="false" style={style} />;
}
