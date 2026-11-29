/** @format */

import { describe, expect, it } from 'vitest';
import {
	buildContainerName,
	buildRemoteWorkspaceUri,
	buildSshHostAlias,
	fileWriteParamsSchema,
	serviceDeployParamsSchema,
	signDaemonTicket,
	slugSchema,
	verifyBearerSecret,
	verifyDaemonTicket,
} from './index.js';

describe('protocol helpers & schemas', () => {
	it('validates slugs strictly', () => {
		expect(slugSchema.safeParse('three-dummi').success).toBe(true);
		expect(slugSchema.safeParse('tdl').success).toBe(true);
		expect(slugSchema.safeParse('../escape').success).toBe(false);
		expect(slugSchema.safeParse('Upper_Case').success).toBe(false);
	});

	it('builds deterministic container names and VS Code remote URIs', () => {
		expect(buildContainerName('tdl', 'bot')).toBe('xernerx_tdl_bot');
		expect(buildSshHostAlias('three-dummi')).toBe('xernerx-three-dummi');
		expect(buildRemoteWorkspaceUri('vscode', 'three-dummi', '/opt/xernerx/projects/', 'tdl')).toBe('vscode://vscode-remote/ssh-remote+xernerx-three-dummi/opt/xernerx/projects/tdl');
		expect(buildRemoteWorkspaceUri('cursor', 'three-dummi', '/opt/xernerx/projects', 'tdl')).toBe('cursor://vscode-remote/ssh-remote+xernerx-three-dummi/opt/xernerx/projects/tdl');
		expect(buildRemoteWorkspaceUri('vscode', 'local-win', 'D:\\Xernerx\\projects\\', 'tdl')).toBe('vscode://vscode-remote/ssh-remote+xernerx-local-win/D:/Xernerx/projects/tdl');
	});

	it('validates deploy source kinds and file path aliases', () => {
		const parsed = serviceDeployParamsSchema.parse({
			projectSlug: 'tdl',
			serviceSlug: 'web',
			source: { kind: 'git-railpack', repoUrl: 'https://github.com/Xernerx/example.git' },
		});
		expect(parsed.source.kind).toBe('git-railpack');
		expect(parsed.restartPolicy).toBe('unless-stopped');

		const byPath = fileWriteParamsSchema.parse({ projectSlug: 'tdl', path: 'src/app.ts', content: 'ok' });
		expect(byPath.relativePath).toBe('src/app.ts');
	});

	it('signs and verifies HMAC-SHA256 daemon tickets and Bearer secrets', () => {
		const secret = 'super_secret_node_key_123';
		expect(verifyBearerSecret(`Bearer ${secret}`, secret)).toBe(true);
		expect(verifyBearerSecret('Bearer wrong_key', secret)).toBe(false);

		const now = 1_750_000_000_000;
		const msTicket = signDaemonTicket({ nodeId: 'three-dummi', userId: 'usr_1', exp: now + 60_000 }, secret);
		const verifiedMs = verifyDaemonTicket(msTicket, 'three-dummi', secret, now);
		expect(verifiedMs.ok).toBe(true);

		const secTicket = signDaemonTicket({ nodeId: 'three-dummi', userId: 'usr_1', exp: Math.floor((now + 60_000) / 1000) }, secret);
		expect(verifyDaemonTicket(secTicket, 'three-dummi', secret, now).ok).toBe(true);
		expect(verifyDaemonTicket(msTicket, 'wrong-node', secret, now).ok).toBe(false);
		expect(verifyDaemonTicket(msTicket, 'three-dummi', secret, now + 61_000).ok).toBe(false);
	});
});
