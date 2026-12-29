<script setup lang="ts">
	import { computed, nextTick, onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { GripVertical, Plus, X } from 'lucide-vue-next';
	import { numberProblem, type Editor } from '../data/cellEditors';
	import { formatPgArray, parsePgArray } from '../data/structuredValues';
	import { usePopover } from './usePopover';
	import UiSelect from './UiSelect.vue';
	import UiDateTimeInput from './UiDateTimeInput.vue';
	import UiNumberInput from './UiNumberInput.vue';
	import { shortcut } from '../../keys';

	/**
	 * PostgreSQL array editor: one row per element, each with the editor of the element type, NULL
	 * elements, reordering by dragging. `cell` opens from a grid cell in a popover; `field` is inline.
	 * Arrays it cannot take apart (more dimensions) are edited as text.
	 */
	const model = defineModel<string>({ required: true });
	const props = defineProps<{ item: Editor; variant?: 'field' | 'cell'; placeholder?: string }>();
	const emit = defineEmits<{ commit: []; cancel: [] }>();
	const { t } = useI18n();

	interface Item {
		id: number;
		value: string | null;
	}
	let nextId = 0;
	const parsed = parsePgArray(model.value);
	/** Null: not a one-dimensional array; the raw text is edited instead. */
	const items = ref<Item[] | null>(parsed ? parsed.map(value => ({ id: nextId++, value })) : null);
	const raw = ref<string>(model.value);
	let changed = false;

	const literal = (): string => (items.value ? formatPgArray(items.value.map(i => i.value)) : raw.value);
	const invalid = computed(() => props.item.kind === 'number' && !!items.value?.some(i => i.value !== null && numberProblem((props.item as { spec: Parameters<typeof numberProblem>[0] }).spec, i.value)));

	/** Something changed: inline the value goes up right away, in a popover on apply. */
	function touched(): void {
		changed = true;
		if (props.variant !== 'cell' && !invalid.value) model.value = literal();
	}
	function apply(): void {
		if (invalid.value) return;
		if (changed) model.value = literal();
		emit('commit');
	}
	const root = ref<HTMLElement | null>(null);
	const list = ref<HTMLElement | null>(null);
	const { pop, style, place } = usePopover(root, { width: 400, height: 400 }, () => props.variant === 'cell' && apply());

	function setValue(index: number, value: string | null): void {
		if (!items.value) return;
		items.value[index].value = value;
		touched();
	}
	async function add(after: number = (items.value?.length ?? 0) - 1): Promise<void> {
		if (!items.value) return;
		items.value.splice(after + 1, 0, { id: nextId++, value: props.item.kind === 'select' ? (props.item.options[0] ?? '') : '' });
		touched();
		await nextTick();
		list.value?.querySelectorAll<HTMLElement>('[data-item]')[after + 1]?.querySelector<HTMLElement>('input, button')?.focus();
	}
	function remove(index: number): void {
		items.value?.splice(index, 1);
		touched();
		if (props.variant !== 'cell') emit('commit');
	}

	// Reordering by dragging the grip.
	const dragFrom = ref<number | null>(null);
	const dragOver = ref<number | null>(null);
	function drop(index: number): void {
		const from = dragFrom.value;
		dragFrom.value = dragOver.value = null;
		if (from === null || from === index || !items.value) return;
		const [moved] = items.value.splice(from, 1);
		items.value.splice(index, 0, moved);
		touched();
		if (props.variant !== 'cell') emit('commit');
	}

	function onKeydown(event: KeyboardEvent): void {
		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			emit('cancel');
		} else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			event.stopPropagation();
			apply();
		}
	}
	// Inline: leaving the whole list commits.
	function onFocusOut(event: FocusEvent): void {
		if (props.variant === 'cell') return;
		const next = event.relatedTarget as Node | null;
		if (next && (root.value?.contains(next) || (next as Element).closest?.('[data-popover-layer]'))) return;
		if (changed && !invalid.value) emit('commit');
	}
	const summary = computed(() => literal() || props.placeholder || '');

	onMounted(async () => {
		if (props.variant !== 'cell') return;
		place();
		await nextTick();
		(list.value?.querySelector<HTMLElement>('input, button') ?? pop.value)?.focus();
	});
</script>

<template>
	<div ref="root" :class="variant === 'cell' ? 'absolute inset-0 z-10' : 'w-full'" @focusout="onFocusOut" @keydown="onKeydown">
		<div v-if="variant === 'cell'" class="flex h-full items-center bg-white px-3 font-mono text-xs text-zinc-500 rounded-[5px] outline-[1.5px] -outline-offset-[1.5px] outline-zinc-800">
			<span class="truncate">{{ summary }}</span>
		</div>
		<Teleport to="body" :disabled="variant !== 'cell'">
			<div
				ref="pop"
				tabindex="-1"
				:class="variant === 'cell' ? 'fixed z-[120] rounded-xl border border-zinc-200 bg-white p-2 text-[13px] shadow-lg outline-none' : 'rounded-md border border-zinc-200 bg-white p-1.5'"
				:style="variant === 'cell' ? style : undefined"
				@keydown="variant === 'cell' && onKeydown($event)"
			>
				<template v-if="items">
					<div ref="list" class="max-h-72 space-y-1 overflow-y-auto">
						<div
							v-for="(entry, i) in items"
							:key="entry.id"
							data-item
							class="group flex items-center gap-1 rounded-md"
							:class="dragOver === i && dragFrom !== i ? 'ring-1 ring-zinc-400' : ''"
							@dragover.prevent="dragOver = i"
							@drop.prevent="drop(i)"
						>
							<span class="grid w-5 shrink-0 cursor-grab place-items-center text-zinc-300 hover:text-zinc-500" draggable="true" :title="t('array.move')" @dragstart="dragFrom = i" @dragend="dragFrom = dragOver = null">
								<GripVertical class="size-3.5" />
							</span>
							<div class="min-w-0 flex-1">
								<UiSelect
									v-if="item.kind === 'select'"
									:model-value="entry.value ?? ''"
									variant="field"
									block
									:label="t('array.item', { n: i + 1 })"
									:placeholder="entry.value === null ? 'null' : ''"
									:options="item.options.map(o => ({ value: o, label: o }))"
									@update:model-value="(v: string) => setValue(i, v)"
								/>
								<UiNumberInput
									v-else-if="item.kind === 'number'"
									:model-value="entry.value ?? ''"
									variant="field"
									:spec="item.spec"
									:placeholder="entry.value === null ? 'null' : ''"
									@update:model-value="(v: string) => setValue(i, v)"
								/>
								<UiDateTimeInput
									v-else-if="item.kind === 'date' || item.kind === 'time' || item.kind === 'datetime'"
									:model-value="entry.value ?? ''"
									variant="field"
									:mode="item.kind"
									:placeholder="entry.value === null ? 'null' : undefined"
									@update:model-value="(v: string) => setValue(i, v)"
								/>
								<input
									v-else
									:value="entry.value ?? ''"
									:placeholder="entry.value === null ? 'null' : ''"
									spellcheck="false"
									class="h-8 w-full rounded-md border border-zinc-200 bg-white px-2.5 font-mono text-xs text-zinc-900 outline-none placeholder:text-zinc-300 focus:border-zinc-500 focus:ring-2 focus:ring-zinc-900/[0.06]"
									@input="setValue(i, ($event.target as HTMLInputElement).value)"
									@keydown.enter.exact.prevent="add(i)"
								/>
							</div>
							<button
								type="button"
								class="h-6 shrink-0 rounded px-1 font-mono text-[10px] transition-colors"
								:class="entry.value === null ? 'bg-zinc-100 text-zinc-700' : 'text-zinc-300 hover:bg-zinc-100 hover:text-zinc-600'"
								:title="t('array.null')"
								@click="setValue(i, entry.value === null ? '' : null)"
							>
								null
							</button>
							<button type="button" class="grid size-6 shrink-0 place-items-center rounded text-zinc-300 hover:bg-zinc-100 hover:text-zinc-700" :title="t('array.remove')" @click="remove(i)"><X class="size-3.5" /></button>
						</div>
						<p v-if="!items.length" class="px-1 py-1.5 text-xs text-zinc-400">{{ t('array.empty') }}</p>
					</div>
					<div class="mt-1.5 flex items-center gap-1">
						<button type="button" class="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900" @click="add()"><Plus class="size-3.5" />{{ t('array.add') }}</button>
						<span class="mr-auto font-mono text-[11px] whitespace-nowrap text-zinc-400">{{ t('array.count', { n: items.length }, items.length) }}</span>
						<template v-if="variant === 'cell'">
							<button type="button" class="h-7 rounded-md px-2.5 text-xs text-zinc-600 hover:bg-zinc-100" @click="emit('cancel')">{{ t('json.cancel') }}</button>
							<button type="button" class="h-7 rounded-md bg-zinc-900 px-2.5 text-xs font-medium whitespace-nowrap text-white hover:bg-zinc-800 disabled:opacity-40" :disabled="invalid" @click="apply"
								>{{ t('json.apply') }} <span class="ml-0.5 text-zinc-400">{{ shortcut('Mod-Enter') }}</span></button
							>
						</template>
					</div>
				</template>
				<template v-else>
					<p class="mb-1.5 text-xs text-zinc-500">{{ t('array.raw') }}</p>
					<input v-model="raw" spellcheck="false" class="h-8 w-full rounded-md border border-zinc-200 bg-white px-2.5 font-mono text-xs outline-none focus:border-zinc-500" @input="touched" @keydown.enter.prevent="apply" />
				</template>
			</div>
		</Teleport>
	</div>
</template>
