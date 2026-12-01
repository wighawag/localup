import {pathHash} from './ports.js';

/** zellij session names are used in socket paths: keep them short and plain. */
const PART_MAX = 24;

function sanitize(part: string): string {
	const cleaned = part
		.replace(/^@/, '')
		.replace(/[^A-Za-z0-9._-]+/g, '-')
		.replace(/-+/g, '-')
		.replace(/^-|-$/g, '');
	return cleaned.slice(0, PART_MAX).replace(/-$/, '');
}

/**
 * `<package name>-<checkout folder name>-<4 hex of the path hash>`, e.g.
 * `jolly-roger-main-7068`. A scoped package name loses its `@` and its `/`
 * becomes `-`; each part is cut to 24 characters.
 */
export function sessionName(
	packageName: string | undefined,
	checkoutRoot: string,
	folderName: string,
): string {
	const hash = pathHash(checkoutRoot).slice(0, 4);
	const parts = [
		packageName ? sanitize(packageName) : '',
		sanitize(folderName),
	].filter((p) => p !== '');
	return [...parts, hash].join('-');
}
