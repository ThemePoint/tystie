import { ref } from 'vue';

/**
 * App-wide tooltips in our own style instead of the native ones. Any element with a `title` gets one:
 * while it is hovered, the title moves to `data-tip` (so the native tooltip stays away) and comes back
 * on leave. Templates keep using plain `title`/`:title`.
 */

export interface Tip {
	text: string;
	anchor: DOMRect;
}

const SHOW_DELAY = 450;
/** Moving from one tooltip to the next within this time shows the next one at once, as macOS does. */
const WARM_MS = 300;

const tip = ref<Tip | null>(null);
let current: Element | null = null;
let observer: MutationObserver | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let hiddenAt = 0;

/** Takes the element's title, so Vue updating it while hovered also reaches the tooltip. */
function takeTitle(el: Element): string | null {
	const title = el.getAttribute('title');
	if (title === null) return el.getAttribute('data-tip');
	el.setAttribute('data-tip', title);
	el.removeAttribute('title');
	return title;
}

function leave(): void {
	clearTimeout(timer);
	observer?.disconnect();
	observer = null;
	if (current) {
		const text = current.getAttribute('data-tip');
		current.removeAttribute('data-tip');
		if (text !== null) current.setAttribute('title', text);
		current = null;
	}
	if (tip.value) hiddenAt = Date.now();
	tip.value = null;
}

function enter(el: Element): void {
	const text = takeTitle(el);
	if (!text?.trim()) return;
	current = el;
	observer = new MutationObserver(() => {
		const next = takeTitle(el);
		if (tip.value && next) tip.value = { ...tip.value, text: next };
	});
	observer.observe(el, { attributes: true, attributeFilter: ['title'] });
	const show = (): void => {
		const value = el.getAttribute('data-tip');
		if (current === el && el.isConnected && value?.trim()) tip.value = { text: value, anchor: el.getBoundingClientRect() };
	};
	if (Date.now() - hiddenAt < WARM_MS) show();
	else timer = setTimeout(show, SHOW_DELAY);
}

function onPointerOver(event: PointerEvent): void {
	const el = (event.target as Element).closest?.('[title], [data-tip]') ?? null;
	if (el === current) return;
	leave();
	if (el) enter(el);
}

let installed = false;

export function installTooltips(): void {
	if (installed) return;
	installed = true;
	document.addEventListener('pointerover', onPointerOver, true);
	document.documentElement.addEventListener('pointerleave', leave);
	// Clicking, typing, scrolling or leaving the window hides it; the anchor may have moved or gone.
	for (const name of ['pointerdown', 'keydown', 'wheel', 'scroll'] as const) window.addEventListener(name, () => tip.value && leave(), true);
	window.addEventListener('blur', leave);
}

export function useTooltip() {
	return { tip };
}
