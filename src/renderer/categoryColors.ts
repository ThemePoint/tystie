import type { CategoryColor } from '../shared/ipc';

// Full class names so Tailwind finds them at build time.
export const CATEGORY_BG: Record<CategoryColor, string> = {
	rose: 'bg-rose-500',
	amber: 'bg-amber-500',
	sky: 'bg-sky-500',
	emerald: 'bg-emerald-500',
	violet: 'bg-violet-500',
	zinc: 'bg-zinc-400',
};

/** Environment badges: tinted background, readable text. */
export const ENVIRONMENT_BADGE: Record<CategoryColor, string> = {
	rose: 'bg-rose-50 text-rose-700',
	amber: 'bg-amber-50 text-amber-700',
	sky: 'bg-sky-50 text-sky-700',
	emerald: 'bg-emerald-50 text-emerald-700',
	violet: 'bg-violet-50 text-violet-700',
	zinc: 'bg-zinc-100 text-zinc-600',
};

/** The frame around the window of a highlighted or protected environment. */
export const ENVIRONMENT_FRAME: Record<CategoryColor, string> = {
	rose: 'border-rose-400 ring-1 ring-rose-400',
	amber: 'border-amber-300 ring-1 ring-amber-300',
	sky: 'border-sky-400 ring-1 ring-sky-400',
	emerald: 'border-emerald-400 ring-1 ring-emerald-400',
	violet: 'border-violet-400 ring-1 ring-violet-400',
	zinc: 'border-zinc-400 ring-1 ring-zinc-400',
};
