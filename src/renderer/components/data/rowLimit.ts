import { ref, watch } from 'vue';

/** Results are cut off at this many rows by the main process: "All" means this many. */
export const MAX_ROWS = 100_000;
/** Choices for how many rows a console or view reads at once (any other number is a custom one). */
export const ROW_LIMITS = [50, 100, 500, 1000, 5000, MAX_ROWS] as const;

const KEY = 'tystie.rowLimit';
const stored = Number(localStorage.getItem(KEY));
/** Rows a console or view reads per run and per "load more"; kept for the next session. */
export const rowLimit = ref<number>(Number.isInteger(stored) && stored >= 1 && stored <= MAX_ROWS ? stored : 1000);
watch(rowLimit, value => localStorage.setItem(KEY, String(value)));
