import i18n from '../i18n';
import { showToast } from './useToast';

/**
 * Puts text on the clipboard and says so in a toast (`message`, else „Copied to clipboard“).
 * Resolves with whether it worked; a failure is shown instead of thrown.
 */
export async function copyToClipboard(text: string, message?: string): Promise<boolean> {
	const { t } = i18n.global;
	try {
		await navigator.clipboard.writeText(text);
		showToast(message ?? t('clipboard.copied'));
		return true;
	} catch (err) {
		showToast(t('clipboard.failed', { message: (err as Error).message }), 'error', 4000);
		return false;
	}
}
