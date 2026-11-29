/** @format */

import fs from 'node:fs/promises';
import path from 'node:path';

export const BEGIN_MARKER = '# BEGIN XERNERX MANAGED KEYS';
export const END_MARKER = '# END XERNERX MANAGED KEYS';

const ALLOWED_KEY_PREFIXES = ['ssh-ed25519 ', 'ssh-rsa ', 'ecdsa-sha2-nistp256 ', 'ecdsa-sha2-nistp384 ', 'ecdsa-sha2-nistp521 ', 'sk-ssh-ed25519@openssh.com ', 'sk-ecdsa-sha2-nistp256@openssh.com '];

export function sanitizePublicKey(rawKey: string): string {
	const trimmed = rawKey.trim();
	if (trimmed.includes('\n') || trimmed.includes('\r')) {
		throw new Error('SSH public key must be a single line');
	}
	if (!ALLOWED_KEY_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) {
		throw new Error('Unsupported or invalid SSH public key format');
	}
	return trimmed;
}

export function mergeAuthorizedKeys(existingContent: string, keys: Array<{ label: string; publicKey: string }>): string {
	const sanitized = keys.map((k) => ({
		label: k.label.replace(/[\r\n]/g, ' ').trim(),
		publicKey: sanitizePublicKey(k.publicKey),
	}));

	const lines = existingContent.split(/\r?\n/);
	const preserved: string[] = [];
	let insideManagedBlock = false;

	for (const line of lines) {
		if (line.trim() === BEGIN_MARKER) {
			insideManagedBlock = true;
			continue;
		}
		if (line.trim() === END_MARKER) {
			insideManagedBlock = false;
			continue;
		}
		if (!insideManagedBlock) {
			preserved.push(line);
		}
	}

	while (preserved.length > 0 && preserved[preserved.length - 1].trim() === '') {
		preserved.pop();
	}

	const managedBlock: string[] = [];
	if (sanitized.length > 0) {
		managedBlock.push(BEGIN_MARKER);
		for (const item of sanitized) {
			managedBlock.push(`# xernerx: ${item.label}`);
			managedBlock.push(item.publicKey);
		}
		managedBlock.push(END_MARKER);
	}

	const combined = [...preserved, ...(preserved.length > 0 && managedBlock.length > 0 ? [''] : []), ...managedBlock];
	return combined.length > 0 ? `${combined.join('\n')}\n` : '';
}

export async function syncAuthorizedKeysFile(filePath: string, keys: Array<{ label: string; publicKey: string }>): Promise<{ syncedCount: number; filePath: string }> {
	const resolved = path.resolve(filePath);
	await fs.mkdir(path.dirname(resolved), { recursive: true });
	let existing = '';
	try {
		existing = await fs.readFile(resolved, 'utf8');
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
	}
	const nextContent = mergeAuthorizedKeys(existing, keys);
	await fs.writeFile(resolved, nextContent, 'utf8');
	if (process.platform !== 'win32') {
		await fs.chmod(resolved, 0o600).catch(() => {});
	}
	return { syncedCount: keys.length, filePath: resolved };
}
