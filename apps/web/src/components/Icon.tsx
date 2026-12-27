import {
  Archive,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ArrowUpRight,
  Ban,
  BookOpen,
  ChartLine,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CircleAlert,
  Clock,
  Copy,
  Database,
  Ellipsis,
  GitFork,
  Globe,
  Layers,
  Lightbulb,
  LoaderCircle,
  type LucideIcon,
  Menu,
  MessageSquare,
  Mic,
  NotebookPen,
  PanelLeft,
  Plus,
  Puzzle,
  RefreshCw,
  RotateCcwClock,
  Search,
  Settings,
  Shield,
  ShieldCheck,
  ShieldX,
  Square,
  SquarePen,
  SquareTerminal,
  TextWrap,
  TimerOff,
  Trash,
  X,
  Zap,
} from "lucide-react";

/**
 * The prototype's sprite (design-baseline/prototype/sprite.svg.txt) as lucide's icons of the same
 * names, imported one by one so the rest of lucide stays out of the bundle; i-trash is lucide's
 * trash (M5-D13).
 */
const ICONS = {
  chevron: ChevronDown,
  "chevron-up": ChevronUp,
  "chevron-right": ChevronRight,
  send: ArrowUp,
  "arrow-down": ArrowDown,
  back: ChevronLeft,
  "arrow-left": ArrowLeft,
  external: ArrowUpRight,
  refresh: RefreshCw,
  check: Check,
  copy: Copy,
  shield: Shield,
  "shield-check": ShieldCheck,
  "shield-x": ShieldX,
  alert: CircleAlert,
  archive: Archive,
  close: X,
  fork: GitFork,
  plus: Plus,
  puzzle: Puzzle,
  menu: Menu,
  more: Ellipsis,
  sidebar: PanelLeft,
  layers: Layers,
  stop: Square,
  mic: Mic,
  terminal: SquareTerminal,
  book: BookOpen,
  chart: ChartLine,
  note: NotebookPen,
  search: Search,
  bulb: Lightbulb,
  loader: LoaderCircle,
  zap: Zap,
  clock: Clock,
  message: MessageSquare,
  settings: Settings,
  globe: Globe,
  pen: SquarePen,
  "timer-off": TimerOff,
  ban: Ban,
  database: Database,
  wrap: TextWrap,
  history: RotateCcwClock,
  trash: Trash,
} as const satisfies Record<string, LucideIcon>;

export type IconName = keyof typeof ICONS;

export function Icon({
  name,
  size = 14,
  className,
}: {
  name: IconName;
  size?: number;
  className?: string;
}) {
  const Drawn = ICONS[name];
  // The prototype's stroke (DESIGN.md: 1.75), not lucide's 2.
  return (
    <Drawn
      size={size}
      strokeWidth={1.75}
      aria-hidden="true"
      {...(className === undefined ? {} : { className })}
    />
  );
}
