import type { Component } from 'vue';
import { CalendarClock, Code, Eye, ListOrdered, ListTree, Puzzle, Server, Shapes, ShieldCheck, SquareFunction, Table2, Tag, UserRound, Workflow, Zap } from 'lucide-vue-next';
import type { ObjectKind } from '../../../shared/ipc';

/** Icon per explorer folder; tables and views included. */
export const KIND_ICONS: Record<ObjectKind | 'table' | 'view', Component> = {
	table: Table2,
	view: Eye,
	function: SquareFunction,
	procedure: Workflow,
	sequence: ListOrdered,
	type: Shapes,
	trigger: Zap,
	event: CalendarClock,
	extension: Puzzle,
	role: UserRound,
	user: UserRound,
	foreignServer: Server,
	eventTrigger: Zap,
	language: Code,
	propertyKey: Tag,
	index: ListTree,
	constraint: ShieldCheck,
};
