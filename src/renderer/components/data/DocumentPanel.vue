<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ChevronDown, ChevronUp, Plus, RefreshCw, Trash2, X } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import type { DocField, DocItem } from '../../../shared/documents';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import UiSelect from '../ui/UiSelect.vue';
	import DocumentEditor from './DocumentEditor.vue';
	import { dialectOf } from '../../../shared/platforms';
	import { FIELD_KINDS, compose, draftOf, idDraft, idLabelOf, keyProblem, literalOf, newDraft, newObjectId, retype, type FieldDraft, type FieldKind } from './docFields';
	import { shortcut } from '../../keys';

	/**
	 * One document to read and edit: field by field (an input per BSON type, nested values as mongosh
	 * source), or as a whole in mongosh syntax. `_id` stays as it is. Saved with ⌘↩ or the button.
	 * Without `doc` it makes a new one: empty, or from `template` (a clone's fields, without `_id`).
	 */
	const props = defineProps<{ connection: Connection; schema: string; table: string; doc: DocItem | null; template?: DocField[] | null; writable: boolean; position?: string; hasPrev?: boolean; hasNext?: boolean }>();
	const emit = defineEmits<{ saved: [doc: DocItem]; created: [doc: DocItem]; close: []; step: [delta: number] }>();
	const isNew = computed(() => props.doc === null);
	const dialect = computed(() => dialectOf(props.connection.engine));
	/** Kinds by their mongosh names, except the source kind elsewhere (Firestore, Cosmos DB). */
	const kindLabel = (k: FieldKind): string => (k === 'code' && dialect.value !== 'mongodb' ? t('docStores.codeKind') : t(`documents.panel.kinds.${k}`));
	const { t } = useI18n();

	const tab = ref<'fields' | 'source'>('fields');
	const drafts = ref<FieldDraft[]>([]);
	const source = ref<string>('');
	const error = ref<string>('');
	const busy = ref<boolean>(false);
	let initialFields = '';

	function reset(): void {
		const fields = props.doc?.fields ?? props.template ?? [];
		drafts.value = fields.filter(f => f.key !== '_id').map(draftOf);
		if (!props.doc) drafts.value = [idDraft(dialect.value), ...drafts.value];
		initialFields = props.doc ? (compose(drafts.value) ?? '') : '';
		source.value = props.doc?.source ?? compose(drafts.value) ?? '{\n  \n}';
		error.value = '';
	}
	watch(() => [props.doc, props.template], reset, { immediate: true });

	const idField = computed(() => props.doc?.fields.find(f => f.key === '_id'));
	const composed = computed(() => compose(drafts.value));
	/** A new document can always be saved (once valid); an existing one when something changed. */
	const dirty = computed(() => isNew.value || (tab.value === 'fields' ? composed.value !== initialFields : source.value !== props.doc?.source));
	const valid = computed(() => tab.value === 'source' || composed.value !== null);

	const kindOptions = computed(() => FIELD_KINDS.map(k => ({ value: k, label: kindLabel(k) })));
	const problemOf = (d: FieldDraft): string => {
		const key = keyProblem(drafts.value, d);
		if (key) return t(`documents.panel.keyErrors.${key}`);
		const value = literalOf(d);
		return value.ok ? '' : t(`documents.panel.valueErrors.${value.error}`);
	};

	/** Switching tabs carries the edits over: fields into the source, or the source back into fields. */
	function switchTab(next: 'fields' | 'source'): void {
		if (next === tab.value) return;
		if (next === 'source' && composed.value !== null && composed.value !== initialFields) source.value = withId(composed.value);
		tab.value = next;
	}
	/** The `_id` line first, as the server keeps it anyway. */
	const withId = (doc: string): string => (idField.value ? doc.replace(/^\{\n?/, `{\n  _id: ${idField.value.source},\n`).replace(/,\n\}$/, '\n}') : doc);

	async function save(): Promise<void> {
		if (!props.writable || busy.value || !valid.value || !dirty.value) return;
		const text = tab.value === 'fields' ? withId(composed.value ?? '{}') : source.value;
		busy.value = true;
		try {
			if (props.doc) {
				const saved = (await window.api.connections.documents(props.connection.id, { op: 'replace', schema: props.schema, table: props.table, id: props.doc.id, source: text })) as DocItem | null;
				if (saved) emit('saved', saved);
				showToast(t('documents.saved'));
			} else {
				const created = (await window.api.connections.documents(props.connection.id, { op: 'insert', schema: props.schema, table: props.table, source: text })) as DocItem | null;
				if (created) emit('created', created);
				showToast(t('documents.added'));
			}
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			busy.value = false;
		}
	}
	function onKeydown(event: KeyboardEvent): void {
		if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
			event.preventDefault();
			void save();
		}
	}
	const addField = (): void => void drafts.value.push(newDraft());
	const removeField = (d: FieldDraft): void => void (drafts.value = drafts.value.filter(o => o !== d));
	const setKind = (d: FieldDraft, kind: FieldKind): void => retype(d, kind);
</script>

<template>
	<div class="flex min-h-0 flex-1 flex-col" @keydown="onKeydown">
		<header class="flex h-10 shrink-0 items-center gap-1 border-b border-zinc-200 pr-1.5 pl-4">
			<span v-if="doc" class="min-w-0 truncate font-mono text-xs text-zinc-700"
				><span class="text-zinc-400">{{ idLabelOf(dialect) }}</span> {{ doc.idText }}</span
			>
			<span v-else class="min-w-0 truncate text-xs font-medium text-zinc-900">{{ t(template ? 'documents.panel.cloneTitle' : 'documents.new') }}</span>
			<template v-if="doc">
				<span class="ml-auto shrink-0 text-[11px] text-zinc-400 tabular-nums">{{ position }}</span>
				<button type="button" class="tool" :disabled="!hasPrev" :title="t('documents.panel.prev')" @click="emit('step', -1)"><ChevronUp class="size-3.5" /></button>
				<button type="button" class="tool" :disabled="!hasNext" :title="t('documents.panel.next')" @click="emit('step', 1)"><ChevronDown class="size-3.5" /></button>
			</template>
			<span v-else class="ml-auto" />
			<button type="button" class="tool" :title="t('documents.panel.close')" @click="emit('close')"><X class="size-3.5" /></button>
		</header>

		<div role="tablist" class="flex shrink-0 gap-1 border-b border-zinc-200 px-3">
			<button v-for="name in ['fields', 'source'] as const" :key="name" type="button" role="tab" class="panel-tab" :aria-selected="tab === name" @click="switchTab(name)">
				{{ t(`documents.panel.tabs.${name}`) }}
				<span v-if="tab === name" class="absolute inset-x-1 -bottom-px h-0.5 rounded-full bg-zinc-900" />
			</button>
		</div>

		<div v-if="tab === 'fields'" class="min-h-0 flex-1 overflow-y-auto px-4 py-3">
			<div class="flex flex-col gap-3">
				<div v-for="d in drafts" :key="d.uid" class="group">
					<div class="mb-1 flex items-center gap-1.5">
						<input v-model="d.key" class="key-input" :readonly="!writable" :aria-label="t('documents.panel.key')" spellcheck="false" />
						<div class="ml-auto flex shrink-0 items-center">
							<UiSelect v-if="writable" :model-value="d.kind" :options="kindOptions" :label="t('documents.panel.kind')" variant="quiet" align="right" @update:model-value="setKind(d, $event)" />
							<span v-else class="text-[11px] text-zinc-400">{{ kindLabel(d.kind) }}</span>
							<button v-if="writable" type="button" class="tool size-6! opacity-0 group-hover:opacity-100 focus:opacity-100 hover:text-rose-600" :title="t('documents.panel.removeField')" @click="removeField(d)"
								><Trash2 class="size-3"
							/></button>
						</div>
					</div>
					<textarea v-if="d.kind === 'string'" v-model="d.text" rows="1" class="field-box field-sizing-content min-h-8 resize-none py-1.5" :readonly="!writable" spellcheck="false" />
					<select v-else-if="d.kind === 'bool'" v-model="d.text" class="field-box h-8" :disabled="!writable">
						<option value="true">true</option>
						<option value="false">false</option>
					</select>
					<p v-else-if="d.kind === 'null'" class="field-box flex h-8 items-center font-mono text-zinc-400">null</p>
					<div v-else-if="d.kind === 'code'" class="overflow-hidden rounded-md border border-zinc-200">
						<DocumentEditor v-model="d.text" @save="save" @cancel="emit('close')" />
					</div>
					<div v-else-if="d.kind === 'objectId'" class="relative">
						<input v-model="d.text" class="field-box h-8 pr-8 font-mono" :readonly="!writable" spellcheck="false" />
						<button
							v-if="writable"
							type="button"
							class="absolute top-1 right-1 grid size-6 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800"
							:title="t('documents.panel.newObjectId')"
							@click="d.text = newObjectId()"
						>
							<RefreshCw class="size-3.5" />
						</button>
					</div>
					<input
						v-else
						v-model="d.text"
						class="field-box h-8 font-mono"
						:class="{ 'text-right tabular-nums': d.kind === 'int' || d.kind === 'double' || d.kind === 'long' || d.kind === 'decimal' }"
						:readonly="!writable"
						:placeholder="d.kind === 'date' ? '2026-12-28T10:00:00Z' : undefined"
						spellcheck="false"
					/>
					<p v-if="problemOf(d)" class="mt-1 text-[11px] text-danger">{{ problemOf(d) }}</p>
				</div>
				<p v-if="!doc" class="text-[11px] text-zinc-400">{{ t('documents.panel.newIdHint') }}</p>
				<button v-if="writable" type="button" class="flex h-8 items-center justify-center gap-1.5 rounded-md border border-dashed border-zinc-300 text-xs text-zinc-500 hover:border-zinc-400 hover:text-zinc-800" @click="addField">
					<Plus class="size-3.5" />{{ t('documents.panel.addField') }}
				</button>
			</div>
		</div>

		<div v-else class="min-h-0 flex-1 overflow-y-auto p-3">
			<div class="overflow-hidden rounded-md border border-zinc-200">
				<DocumentEditor v-model="source" @save="save" @cancel="emit('close')" />
			</div>
			<p class="mt-2 text-[11px] text-zinc-400">{{ t('documents.newHint') }}</p>
		</div>

		<footer v-if="writable" class="flex shrink-0 flex-col gap-2 border-t border-zinc-200 px-4 py-2.5">
			<p v-if="error" class="font-mono text-xs text-danger" data-selectable>{{ error }}</p>
			<div class="flex items-center justify-end gap-2">
				<button v-if="doc" type="button" class="action" :disabled="!dirty" @click="reset">{{ t('documents.panel.discard') }}</button>
				<button v-else type="button" class="action" @click="emit('close')">{{ t('queue.cancel') }}</button>
				<button type="button" class="submit" :disabled="!dirty || !valid || busy" @click="save"
					>{{ t(doc ? 'documents.save' : 'documents.add') }} <kbd class="font-sans text-[11px] opacity-60">{{ shortcut('Mod-Enter') }}</kbd></button
				>
			</div>
		</footer>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.tool {
		@apply grid size-7 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40;
	}
	.panel-tab {
		@apply relative flex h-9 items-center gap-1.5 px-2 text-xs text-zinc-500 transition-colors hover:text-zinc-900 aria-selected:font-medium aria-selected:text-zinc-900;
	}
	.key-input {
		@apply h-6 min-w-0 flex-1 rounded border border-transparent bg-transparent px-1 -ml-1 font-mono text-xs font-medium text-zinc-700 outline-none hover:border-zinc-200 focus:border-zinc-400 read-only:hover:border-transparent;
	}
	.field-box {
		@apply block w-full rounded-md border border-zinc-200 bg-white px-2.5 text-xs text-zinc-800 outline-none focus:border-zinc-500;
	}
	.action {
		@apply inline-flex h-8 shrink-0 items-center rounded-lg border border-zinc-200 bg-white px-3 text-xs font-medium whitespace-nowrap text-zinc-700 hover:bg-zinc-50 disabled:opacity-40;
	}
	.submit {
		@apply inline-flex h-8 shrink-0 items-center gap-2 rounded-lg bg-zinc-900 px-3 text-xs font-medium whitespace-nowrap text-white hover:bg-zinc-800 disabled:opacity-40;
	}
</style>
