import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';

/**
 * CodeMirror's default highlighting, with its colours as CSS variables (style.css), so the
 * editors follow light and dark mode. Takes precedence over the default (a fallback in basicSetup).
 */
export const appHighlighting = syntaxHighlighting(
	HighlightStyle.define([
		{ tag: tags.meta, color: 'var(--cm-meta)' },
		{ tag: tags.link, textDecoration: 'underline' },
		{ tag: tags.heading, textDecoration: 'underline', fontWeight: 'bold' },
		{ tag: tags.emphasis, fontStyle: 'italic' },
		{ tag: tags.strong, fontWeight: 'bold' },
		{ tag: tags.strikethrough, textDecoration: 'line-through' },
		{ tag: tags.keyword, color: 'var(--cm-keyword)' },
		{ tag: [tags.atom, tags.bool, tags.url, tags.contentSeparator, tags.labelName], color: 'var(--cm-atom)' },
		{ tag: [tags.literal, tags.inserted], color: 'var(--cm-literal)' },
		{ tag: [tags.string, tags.deleted], color: 'var(--cm-string)' },
		{ tag: [tags.regexp, tags.escape, tags.special(tags.string)], color: 'var(--cm-regexp)' },
		{ tag: tags.definition(tags.variableName), color: 'var(--cm-definition)' },
		{ tag: tags.local(tags.variableName), color: 'var(--cm-local)' },
		{ tag: [tags.typeName, tags.namespace], color: 'var(--cm-type)' },
		{ tag: tags.className, color: 'var(--cm-class)' },
		{ tag: [tags.special(tags.variableName), tags.macroName], color: 'var(--cm-special)' },
		{ tag: tags.definition(tags.propertyName), color: 'var(--cm-property)' },
		{ tag: tags.comment, color: 'var(--cm-comment)' },
		{ tag: tags.invalid, color: 'var(--cm-invalid)' },
	]),
);
