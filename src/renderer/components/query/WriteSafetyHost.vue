<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { TriangleAlert } from 'lucide-vue-next';
	import UiDialog from '../ui/UiDialog.vue';
	import { settleWritePrompt, writePrompt, type WriteRisk } from './writeGuard';

	/** The question before a console run writes (see writeGuard): protected environment, no WHERE, large counts. */
	const { t, locale } = useI18n();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);
	const typed = ref<string>('');
	let answer = false;
	watch(writePrompt, () => {
		answer = false;
		typed.value = '';
	});
	const confirmed = computed(() => !writePrompt.value?.typeName || typed.value.trim() === writePrompt.value.connection.name);
	function answerWith(ok: boolean): void {
		if (ok && !confirmed.value) return;
		answer = ok;
		dialog.value?.close();
	}

	const num = (n: number): string => n.toLocaleString(locale.value);
	function line(risk: WriteRisk): string {
		const { check, rows } = risk;
		if (check.lang === 'mongo') return mongoLine(risk);
		if (check.lang === 'cypher' && check.kind !== 'drop') return cypherLine(risk);
		if (check.lang === 'redis') return redisLine(risk);
		if (check.lang === 'kv') return kvLine(risk);
		if (check.lang === 'vector') return vectorLine(risk);
		if (check.lang === 'bigtable') return t(check.op === 'deleteAll' ? 'bigtable.safety.deleteAll' : 'bigtable.safety.deletePrefix', { target: check.target ?? '', n: num(risk.rows ?? 0) }, risk.rows ?? 0);
		const table = check.target ?? '';
		if (check.kind === 'truncate') return t('writeSafety.dialog.truncate', { table });
		if (check.kind === 'drop') return t('writeSafety.dialog.drop', { target: table });
		const kind = check.kind === 'delete' ? 'Delete' : 'Update';
		if (check.unfiltered) return rows !== undefined && check.limit === undefined ? t(`writeSafety.dialog.unfiltered${kind}Count`, { table, n: num(rows) }, rows) : t(`writeSafety.dialog.unfiltered${kind}`, { table });
		return t(`writeSafety.dialog.estimate${kind}`, { table, n: num(rows ?? 0) }, rows ?? 0);
	}
	/** Qdrant, Weaviate, Milvus, Chroma: a collection dropped, its entries deleted or changed (counted first). */
	function vectorLine({ check, rows }: WriteRisk): string {
		const target = check.target ?? '';
		const n = rows ?? 0;
		if (check.kind === 'drop') return check.op !== 'drop' ? t('vector.safety.dropOther', { target }) : rows !== undefined ? t('vector.safety.dropCount', { target, n: num(n) }, n) : t('vector.safety.drop', { target });
		if (check.kind === 'delete' || check.kind === 'truncate') {
			if (check.unfiltered || check.kind === 'truncate') return rows !== undefined ? t('vector.safety.deleteAllCount', { target, n: num(n) }, n) : t('vector.safety.deleteAll', { target });
			return t('vector.safety.deleteCount', { target, n: num(n) }, n);
		}
		const op = check.op ?? '';
		if (check.unfiltered && rows === undefined) return t('vector.safety.updateAll', { op, target });
		return t('vector.safety.updateCount', { op, target, n: num(n) }, n);
	}
	/** deleteMany / updateMany / remove without a filter, counts with one, drop() and dropDatabase(). */
	function mongoLine({ check, rows }: WriteRisk): string {
		const collection = check.target ?? '';
		const op = check.op ?? '';
		if (check.kind === 'drop') {
			if (check.op !== 'dropDatabase') return t('writeSafety.dialog.mongo.drop', { collection });
			return check.target ? t('writeSafety.dialog.mongo.dropDatabase', { database: check.target }) : t('writeSafety.dialog.mongo.dropCurrentDatabase');
		}
		const kind = check.kind === 'delete' ? 'Delete' : 'Update';
		if (check.unfiltered) return rows !== undefined ? t(`writeSafety.dialog.mongo.unfiltered${kind}Count`, { op, collection, n: num(rows) }, rows) : t(`writeSafety.dialog.mongo.unfiltered${kind}`, { op, collection });
		return t(`writeSafety.dialog.mongo.estimate${kind}`, { collection, n: num(rows ?? 0) }, rows ?? 0);
	}
	/** DELETE / SET / REMOVE after a MATCH without WHERE (every node, every node with a label, every match), counts with one. */
	function cypherLine({ check, rows }: WriteRisk): string {
		const op = check.op ?? '';
		const kind = check.kind === 'delete' ? 'Delete' : 'Update';
		if (check.unfiltered) {
			if (check.scope === 'pattern') return t(`writeSafety.dialog.cypher.unfiltered${kind}Pattern`, { op, pattern: check.target ?? '' });
			const scope = check.scope === 'label' ? 'Label' : 'All';
			const values = { op, label: check.target ?? '', n: num(rows ?? 0) };
			return rows !== undefined ? t(`writeSafety.dialog.cypher.unfiltered${kind}${scope}Count`, values, rows) : t(`writeSafety.dialog.cypher.unfiltered${kind}${scope}`, values);
		}
		const unit = check.unit === 'relationship' ? 'Relationship' : 'Node';
		return t(`writeSafety.dialog.cypher.estimate${kind}${kind === 'Delete' ? unit : 'Node'}`, { n: num(rows ?? 0) }, rows ?? 0);
	}
	/** FLUSHDB / FLUSHALL with the keys counted, and the server commands. */
	function redisLine({ check, rows }: WriteRisk): string {
		if (check.op === 'FLUSHDB') {
			const which = check.target !== undefined ? 'flushdb' : 'flushdbCurrent';
			return rows !== undefined ? t(`writeSafety.dialog.redis.${which}Count`, { db: check.target ?? '', n: num(rows) }, rows) : t(`writeSafety.dialog.redis.${which}`, { db: check.target ?? '' });
		}
		if (check.op === 'FLUSHALL') return rows !== undefined ? t('writeSafety.dialog.redis.flushallCount', { n: num(rows) }, rows) : t('writeSafety.dialog.redis.flushall');
		if (check.op === 'CONFIG SET') return t('writeSafety.dialog.redis.configSet', { setting: check.target ?? '' });
		if (check.op === 'SCRIPT FLUSH') return t('writeSafety.dialog.redis.scriptFlush');
		if (check.op === 'FUNCTION FLUSH') return t('writeSafety.dialog.redis.functionFlush');
		return t('writeSafety.dialog.redis.shutdown');
	}
	/** Memcached flush_all with the items counted, deleting a key/value folder with its keys counted. */
	function kvLine({ check, rows }: WriteRisk): string {
		if (check.op === 'deletePrefix') return t('kvstore.safety.deletePrefix', { prefix: check.target ?? '', n: num(rows ?? 0) }, rows ?? 0);
		return rows !== undefined ? t('kvstore.safety.flushAllCount', { n: num(rows) }, rows) : t('kvstore.safety.flushAll');
	}
	const preview = (sql: string): string => (sql.length > 160 ? `${sql.slice(0, 160)} …` : sql);
	const title = computed(() => (writePrompt.value?.protectedEnv || writePrompt.value?.typeName ? t('production.confirm.title', { name: writePrompt.value.connection.name }) : t('writeSafety.dialog.title')));
</script>

<template>
	<UiDialog v-if="writePrompt" ref="dialog" :title="title" :close-label="t('writeSafety.dialog.cancel')" width="max-w-lg" alert @close="settleWritePrompt(answer)">
		<form id="write-safety-form" class="flex flex-col gap-3" @submit.prevent="answerWith(true)">
			<p v-if="writePrompt.protectedEnv">{{ t('production.confirm.message', { n: writePrompt.writes }, writePrompt.writes) }}</p>
			<ul v-if="writePrompt.risks.length" class="flex flex-col gap-2">
				<li v-for="(risk, i) in writePrompt.risks" :key="i" class="rounded-lg border border-zinc-200 px-3 py-2">
					<p class="flex items-start gap-2 text-zinc-800">
						<TriangleAlert v-if="risk.unfiltered || risk.large" class="mt-0.5 size-3.5 shrink-0 text-amber-600" />
						<span>{{ line(risk) }}</span>
					</p>
					<!-- "all N rows" already says it for statements without WHERE; a count with WHERE gets the limit it is over. -->
					<p v-if="risk.large && !risk.unfiltered" class="mt-0.5 text-xs text-zinc-500">{{ t(risk.check.lang ? 'writeSafety.dialog.overLimit' : 'writeSafety.dialog.overThreshold', { limit: num(writePrompt.threshold) }) }}</p>
					<p class="mt-1 truncate font-mono text-xs text-zinc-500" :title="risk.sql" data-selectable>{{ preview(risk.sql) }}</p>
				</li>
			</ul>
			<p v-if="writePrompt.risks.some(r => r.rows !== undefined)" class="text-xs text-zinc-500">{{ t('writeSafety.dialog.counted') }}</p>
			<p v-if="writePrompt.transaction" class="text-xs text-zinc-500">{{ t('writeSafety.dialog.transaction') }}</p>
			<label v-if="writePrompt.typeName" class="block rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs text-rose-700">
				<span class="mb-1 block">{{ t('writeSafety.dialog.typeName', { name: writePrompt.connection.name }) }}</span>
				<input v-model="typed" class="field-input bg-white font-mono" spellcheck="false" :placeholder="writePrompt.connection.name" autofocus />
			</label>
		</form>
		<template #footer>
			<button type="button" class="btn-secondary" :autofocus="!writePrompt.typeName" @click="answerWith(false)">{{ t('writeSafety.dialog.cancel') }}</button>
			<button type="submit" form="write-safety-form" class="btn-danger" :disabled="!confirmed">{{ t('writeSafety.dialog.run') }}</button>
		</template>
	</UiDialog>
</template>
