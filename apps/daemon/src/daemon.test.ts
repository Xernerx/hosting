/** @format */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import type { DaemonWsServerMessage } from '@xernerx-hosting/protocol';
import { XernerxDaemonServer } from './agent.js';
import { signDaemonTicket } from './auth.js';
import { loadDaemonConfig } from './config.js';
import { PathEscapeError, ProjectFsService } from './files/fs-service.js';
import { buildCaddyConfig } from './proxy/caddy.js';
import { BEGIN_MARKER, END_MARKER, mergeAuthorizedKeys, sanitizePublicKey } from './ssh/keys-sync.js';

const tempDirs: string[] = [];
const activeDaemons: XernerxDaemonServer[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xernerx-daemon-test-'));
	tempDirs.push(dir);
	return dir;
}

async function startTestDaemon(overrides: Partial<{ nodeId: string; nodeSecret: string; metricsIntervalMs: number }> = {}) {
	const root = await makeTempDir();
	const config = loadDaemonConfig({
		DAEMON_HOST: '127.0.0.1',
		DAEMON_PORT: '0',
		NODE_ID: overrides.nodeId ?? 'three-dummi',
		NODE_SECRET: overrides.nodeSecret ?? 'test_wings_node_secret_999',
		PROJECTS_ROOT: path.join(root, 'projects'),
		SSH_AUTHORIZED_KEYS_PATH: path.join(root, 'authorized_keys'),
		CADDY_ADMIN_URL: 'http://127.0.0.1:1',
		METRICS_INTERVAL_MS: String(overrides.metricsIntervalMs ?? 250),
	});
	const daemon = new XernerxDaemonServer(config);
	activeDaemons.push(daemon);
	const { port } = await daemon.start();
	return { daemon, config, port, baseUrl: `http://127.0.0.1:${port}`, wsUrl: `ws://127.0.0.1:${port}/ws` };
}

afterEach(async () => {
	while (activeDaemons.length > 0) {
		const daemon = activeDaemons.pop()!;
		await daemon.stop();
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true });
	}
});

describe('ProjectFsService security & operations', () => {
	it('creates, reads, writes, searches, renames, and deletes files inside project root', async () => {
		const root = await makeTempDir();
		const svc = new ProjectFsService(root);

		await svc.create('tdl', 'src/index.ts', 'file', 'console.log("hello xernerx");\n');
		const read = await svc.read('tdl', 'src/index.ts');
		expect(read.content).toContain('hello xernerx');

		await svc.write('tdl', 'src/index.ts', 'console.log("updated token");\n');
		const search = await svc.search('tdl', 'updated');
		expect(search.matches).toHaveLength(1);
		expect(search.matches[0].path).toBe('src/index.ts');

		await svc.rename('tdl', 'src/index.ts', 'src/main.ts');
		const listed = await svc.list('tdl', 'src');
		expect(listed.entries.map((e) => e.name)).toEqual(['main.ts']);

		await svc.remove('tdl', 'src/main.ts');
		const afterDelete = await svc.list('tdl', 'src');
		expect(afterDelete.entries).toHaveLength(0);
	});

	it('blocks path traversal and project root deletion', async () => {
		const root = await makeTempDir();
		const svc = new ProjectFsService(root);
		await svc.ensureProjectDir('tdl');

		await expect(svc.read('tdl', '../secret.txt')).rejects.toThrow(PathEscapeError);
		await expect(svc.write('tdl', '../../outside.txt', 'nope')).rejects.toThrow(PathEscapeError);
		await expect(svc.remove('tdl', '')).rejects.toThrow(PathEscapeError);
	});

	it('rejects binary files in text editor', async () => {
		const root = await makeTempDir();
		const svc = new ProjectFsService(root);
		const dir = await svc.ensureProjectDir('tdl');
		await fs.writeFile(path.join(dir, 'bin.dat'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

		await expect(svc.read('tdl', 'bin.dat')).rejects.toThrow(/Binary file/);
	});
});

describe('Caddy JSON config builder', () => {
	it('builds routes with path-prefix priority and Cloudflare DNS-01 TLS policy', () => {
		const cfg = buildCaddyConfig({
			routes: [
				{ id: 'r1', hostname: 'app.xernerx.com', upstreamHost: 'xernerx_tdl_web', upstreamPort: 3000, pathPrefix: '/', tlsMode: 'http01' },
				{ id: 'r2', hostname: 'app.xernerx.com', upstreamHost: 'xernerx_tdl_api', upstreamPort: 4000, pathPrefix: '/api', tlsMode: 'cloudflare-dns01' },
			],
			cloudflareApiToken: 'cf_test_token',
			cloudflareSubjects: ['*.xernerx.com'],
		});

		const routes = cfg.apps.http.servers.xernerx_https.routes;
		expect(routes).toHaveLength(2);
		expect(routes[0]['@id']).toBe('route_r2');
		expect(routes[1]['@id']).toBe('route_r1');
		expect(cfg.apps.tls?.automation.policies).toHaveLength(1);
		const policy = cfg.apps.tls!.automation.policies[0] as { subjects: string[] };
		expect(policy.subjects).toContain('*.xernerx.com');
		expect(policy.subjects).toContain('app.xernerx.com');
	});
});

describe('SSH authorized_keys merger', () => {
	it('preserves manual keys and replaces only the managed block', () => {
		const existing = ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIManualKey root@linode', BEGIN_MARKER, '# xernerx: old', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOldKey old@host', END_MARKER].join('\n');
		const merged = mergeAuthorizedKeys(existing, [{ label: 'dummi-laptop', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINewKey dummi@pc' }]);

		expect(merged).toContain('ManualKey');
		expect(merged).not.toContain('OldKey');
		expect(merged).toContain('NewKey');
		expect(merged).toContain(BEGIN_MARKER);
		expect(merged).toContain(END_MARKER);
	});

	it('rejects malformed or multiline keys', () => {
		expect(() => sanitizePublicKey('ssh-ed25519 AAA\nssh-ed25519 BBB')).toThrow();
		expect(() => sanitizePublicKey('not-a-valid-key')).toThrow();
	});
});

describe('XernerxDaemonServer HTTP & WebSocket Wings Listener', () => {
	it('serves GET /health with CORS headers', async () => {
		const { baseUrl, config } = await startTestDaemon();

		const preflight = await fetch(`${baseUrl}/rpc`, { method: 'OPTIONS' });
		expect(preflight.status).toBe(204);
		expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
		expect(preflight.headers.get('access-control-allow-methods')).toContain('POST');

		const res = await fetch(`${baseUrl}/health`);
		expect(res.status).toBe(200);
		expect(res.headers.get('access-control-allow-origin')).toBe('*');
		const body = (await res.json()) as { ok: boolean; nodeId: string; version: string; timestamp: number };
		expect(body.ok).toBe(true);
		expect(body.nodeId).toBe(config.nodeId);
		expect(body.version).toBe(config.version);
		expect(typeof body.timestamp).toBe('number');
	});

	it('enforces Bearer secret on POST /rpc and executes node.info & files.* RPCs', async () => {
		const { baseUrl, config } = await startTestDaemon();

		const noAuth = await fetch(`${baseUrl}/rpc`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ method: 'node.info' }),
		});
		expect(noAuth.status).toBe(401);

		const badAuth = await fetch(`${baseUrl}/rpc`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: 'Bearer wrong-secret-value',
			},
			body: JSON.stringify({ method: 'node.info' }),
		});
		expect(badAuth.status).toBe(401);

		const infoRes = await fetch(`${baseUrl}/rpc`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bearer ${config.nodeSecret}`,
			},
			body: JSON.stringify({ method: 'node.info' }),
		});
		expect(infoRes.status).toBe(200);
		const infoBody = (await infoRes.json()) as {
			ok: boolean;
			result: { nodeId: string; capabilities: { os: string }; metricsSnapshot: { memoryTotalBytes: number } };
		};
		expect(infoBody.ok).toBe(true);
		expect(infoBody.result.nodeId).toBe(config.nodeId);
		expect(infoBody.result.capabilities.os.length).toBeGreaterThan(0);
		expect(infoBody.result.metricsSnapshot.memoryTotalBytes).toBeGreaterThan(0);

		const escapeRes = await fetch(`${baseUrl}/rpc`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bearer ${config.nodeSecret}`,
			},
			body: JSON.stringify({
				method: 'files.read',
				params: { projectSlug: 'tdl', relativePath: '../outside.env' },
			}),
		});
		expect(escapeRes.status).toBe(400);
		const escapeBody = (await escapeRes.json()) as { ok: boolean; error: string };
		expect(escapeBody.ok).toBe(false);
	});

	it('rejects expired or mismatched HMAC tickets on WS /ws', async () => {
		const { wsUrl, config } = await startTestDaemon();

		const expiredTicket = signDaemonTicket(
			{
				nodeId: config.nodeId,
				userId: 'usr_staff_1',
				exp: Date.now() - 10_000,
			},
			config.nodeSecret
		);

		await expect(
			new Promise((resolve, reject) => {
				const ws = new WebSocket(`${wsUrl}?ticket=${encodeURIComponent(expiredTicket)}`);
				ws.once('open', () => resolve('opened'));
				ws.once('error', reject);
			})
		).rejects.toThrow(/401/);

		const wrongNodeTicket = signDaemonTicket(
			{
				nodeId: 'other-node',
				userId: 'usr_staff_1',
				exp: Date.now() + 60_000,
			},
			config.nodeSecret
		);

		await expect(
			new Promise((resolve, reject) => {
				const ws = new WebSocket(`${wsUrl}?ticket=${encodeURIComponent(wrongNodeTicket)}`);
				ws.once('open', () => resolve('opened'));
				ws.once('error', reject);
			})
		).rejects.toThrow(/401/);
	});

	it('authenticates WS /ws?ticket=..., pushes hello + metrics, and executes live files.write & files.read RPCs', async () => {
		const { wsUrl, config } = await startTestDaemon({ metricsIntervalMs: 150 });

		const validTicket = signDaemonTicket(
			{
				nodeId: config.nodeId,
				userId: 'usr_staff_1',
				exp: Date.now() + 60_000,
			},
			config.nodeSecret
		);

		const received: DaemonWsServerMessage[] = [];
		const waiters: Array<(msg: DaemonWsServerMessage) => boolean> = [];

		const ws = new WebSocket(`${wsUrl}?ticket=${encodeURIComponent(validTicket)}`);
		ws.on('message', (raw) => {
			const msg = JSON.parse(raw.toString('utf8')) as DaemonWsServerMessage;
			received.push(msg);
			for (let i = waiters.length - 1; i >= 0; i--) {
				if (waiters[i](msg)) {
					waiters.splice(i, 1);
				}
			}
		});

		const waitFor = <T extends DaemonWsServerMessage>(predicate: (msg: DaemonWsServerMessage) => msg is T, timeoutMs = 5000): Promise<T> => {
			const existing = received.find(predicate);
			if (existing) return Promise.resolve(existing);
			return new Promise<T>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error('Timed out waiting for WS frame')), timeoutMs);
				waiters.push((msg) => {
					if (predicate(msg)) {
						clearTimeout(timer);
						resolve(msg);
						return true;
					}
					return false;
				});
			});
		};

		const hello = await waitFor((m): m is Extract<DaemonWsServerMessage, { type: 'hello' }> => m.type === 'hello');
		expect(hello.nodeId).toBe(config.nodeId);
		expect(hello.capabilities.pty).toBe(true);

		const initialMetrics = await waitFor((m): m is Extract<DaemonWsServerMessage, { type: 'metrics' }> => m.type === 'metrics');
		expect(initialMetrics.snapshot.memoryTotalBytes).toBeGreaterThan(0);

		ws.send(
			JSON.stringify({
				id: 'req_write_1',
				type: 'rpc',
				method: 'files.write',
				params: {
					projectSlug: 'virtue',
					relativePath: 'src/server.ts',
					content: 'export const status = "wings-live";\n',
				},
			})
		);

		const writeRes = await waitFor((m): m is Extract<DaemonWsServerMessage, { type: 'rpc_result' }> => m.type === 'rpc_result' && m.id === 'req_write_1');
		expect(writeRes.ok).toBe(true);

		ws.send(
			JSON.stringify({
				id: 'req_read_1',
				type: 'rpc',
				method: 'files.read',
				params: {
					projectSlug: 'virtue',
					relativePath: 'src/server.ts',
				},
			})
		);

		const readRes = await waitFor((m): m is Extract<DaemonWsServerMessage, { type: 'rpc_result' }> => m.type === 'rpc_result' && m.id === 'req_read_1');
		expect(readRes.ok).toBe(true);
		if (readRes.ok) {
			expect((readRes.result as { content: string }).content).toBe('export const status = "wings-live";\n');
		}

		ws.close();
	});
});
