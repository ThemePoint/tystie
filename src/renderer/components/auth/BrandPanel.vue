<script setup lang="ts">
	import { useI18n } from 'vue-i18n';
	import { Database, Layers, Search, ShieldCheck } from 'lucide-vue-next';
	import appLogo from '../../../../assets/logo.svg';
	import Wordmark from '../ui/Wordmark.vue';
	import { PLATFORMS, type PlatformIcon } from '../../../shared/platforms';

	const logos = PLATFORMS.map(p => ({ id: p.id, label: p.label, path: (p.icon as PlatformIcon).path }));
	/** Seconds per loop: about the same speed however many databases there are. */
	const loopSeconds = `${logos.length * 3}s`;

	const { t } = useI18n();

	const features = [
		{ icon: ShieldCheck, title: 'auth.brand.vaultTitle', body: 'auth.brand.vaultBody' },
		{ icon: Search, title: 'auth.brand.speedTitle', body: 'auth.brand.speedBody' },
		{ icon: Layers, title: 'auth.brand.organizeTitle', body: 'auth.brand.organizeBody' },
	] as const;
</script>

<template>
	<aside class="brand relative flex h-full flex-col overflow-hidden bg-zinc-950 px-12 pt-20 pb-10 text-zinc-100">
		<div class="flex items-center gap-2.5">
			<!-- The same tile as the app icon. -->
			<span class="grid size-10 place-items-center rounded-[11px] bg-[#12151a] ring-1 ring-white/10"><img :src="appLogo" alt="" class="size-9" draggable="false" /></span>
			<Wordmark class="text-[17px]" />
		</div>

		<div class="my-auto max-w-md py-10">
			<h2 class="text-[28px] leading-tight font-semibold tracking-tight whitespace-pre-line">{{ t('auth.brand.headline') }}</h2>
			<p class="mt-4 text-sm leading-relaxed text-zinc-400">{{ t('auth.brand.subtitle') }}</p>

			<ul class="mt-10 flex flex-col gap-5">
				<li v-for="feature in features" :key="feature.title" class="flex gap-3.5">
					<span class="grid size-8 shrink-0 place-items-center rounded-lg border border-white/10 bg-white/5"><component :is="feature.icon" class="size-4 text-emerald-400" /></span>
					<div>
						<div class="font-medium text-zinc-100">{{ t(feature.title) }}</div>
						<div class="mt-0.5 text-zinc-400">{{ t(feature.body) }}</div>
					</div>
				</li>
			</ul>
		</div>

		<!-- Supported databases, running by; the list is there twice so the loop has no seam. -->
		<div class="marquee -mx-12 overflow-hidden" :aria-label="logos.map(l => l.label).join(', ')" role="img">
			<div class="marquee-track flex w-max items-center text-zinc-500">
				<template v-for="copy in 2" :key="copy">
					<div v-for="logo in logos" :key="`${copy}-${logo.id}`" class="flex shrink-0 items-center gap-2.5 px-5" :aria-hidden="copy === 2 || undefined">
						<svg v-if="logo.path" viewBox="0 0 24 24" class="size-7" fill="currentColor"><path :d="logo.path" /></svg>
						<!-- No brand logo for this one (as in EngineBadge): the generic database icon. -->
						<Database v-else class="size-7" :stroke-width="1.5" />
						<span class="text-sm font-medium whitespace-nowrap">{{ logo.label }}</span>
					</div>
				</template>
			</div>
		</div>
	</aside>
</template>

<style scoped>
	/* Faint dot grid as texture. */
	.brand {
		background-image: radial-gradient(rgb(255 255 255 / 0.07) 1px, transparent 1px);
		background-size: 22px 22px;
	}

	/* Logos fade in and out at the panel's edges. */
	.marquee {
		mask-image: linear-gradient(to right, transparent, black 15%, black 85%, transparent);
	}
	.marquee-track {
		animation: marquee v-bind(loopSeconds) linear infinite;
	}
	.marquee:hover .marquee-track {
		animation-play-state: paused;
	}
	@keyframes marquee {
		to {
			transform: translateX(-50%);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.marquee-track {
			animation: none;
		}
	}
</style>
