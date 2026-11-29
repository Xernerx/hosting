/** @format */

import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import { WebSocket, WebSocketServer } from 'ws';
import {
	daemonWsClientMessageSchema,
	fileCreateParamsSchema,
	fileDeleteParamsSchema,
	fileReadParamsSchema,
	fileRenameParamsSchema,
	fileSearchParamsSchema,
	fileTreeParamsSchema,
	fileWriteParamsSchema,
	httpRpcRequestSchema,
	proxySyncParamsSchema,
	serviceActionParamsSchema,
	serviceControlParamsSchema,
	serviceDeployParamsSchema,
	slugSchema,
	sshKeySyncParamsSchema,
	type DaemonWsServerMessage,
	type HostMetricsSnapshot,
	type NodeCapabilities,
	type RpcMethod,
} from '@xernerx-hosting/protocol';
import { z } from 'zod';
import { verifyHttpBearerAuth, verifyWsUpgradeAuth } from './auth.js';
import type { DaemonConfig } from './config.js';
import { DockerServiceManager, type ActiveStream } from './docker/manager.js';
import { PathEscapeError, ProjectFsService } from './files/fs-service.js';
import { MetricsCollector } from './metrics/collector.js';
import { CaddyProxyManager } from './proxy/caddy.js';
import { syncAuthorizedKeysFile } from './ssh/keys-sync.js';
import { openProjectTerminal } from './terminal/pty-service.js';

const MAX_HTTP_BODY_BYTES = 16 * 1024 * 1024;
const CAPABILITIES_TTL_MS = 30_000;

function formatErrorMessage(err: unknown): string {
	if (err instanceof z.ZodError) {
		return err.issues.map((issue) => `${issue.path.join('.') || 'params'}: ${issue.message}`).join('; ');
	}
	if (err instanceof Error) {
		return err.message;
	}
	return String(err);
}

function setCorsHeaders(res: ServerResponse): void {
	res.setHeader('Access-Control-Allow-Origin', '*');
	res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
	res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
	res.setHeader('Access-Control-Allow-Private-Network', 'true');
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
	setCorsHeaders(res);
	res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
	res.end(JSON.stringify(payload));
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = [];
	let totalBytes = 0;

	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		totalBytes += buf.length;
		if (totalBytes > MAX_HTTP_BODY_BYTES) {
			throw Object.assign(new Error('Request body exceeds maximum size limit'), { statusCode: 413 });
		}
		chunks.push(buf);
	}

	const raw = Buffer.concat(chunks).toString('utf8').trim();
	if (!raw) return {};
	try {
		return JSON.parse(raw);
	} catch {
		throw Object.assign(new Error('Invalid JSON request body'), { statusCode: 400 });
	}
}

export class XernerxDaemonServer {
	private httpServer: http.Server | null = null;
	private wss: WebSocketServer | null = null;
	private metricsTimer: NodeJS.Timeout | null = null;
	private boundPort = 0;

	private readonly clients = new Map<WebSocket, Map<string, ActiveStream>>();
	private cachedCapabilities: { value: NodeCapabilities; expiresAt: number } | null = null;
	private latestMetricsSnapshot: HostMetricsSnapshot | null = null;

	readonly fsService: ProjectFsService;
	readonly docker: DockerServiceManager;
	readonly caddy: CaddyProxyManager;
	readonly metrics: MetricsCollector;

	constructor(private readonly config: DaemonConfig) {
		this.fsService = new ProjectFsService(config.projectsRoot);
		this.docker = new DockerServiceManager(config.dockerSocket, config.projectsRoot);
		this.caddy = new CaddyProxyManager(config.caddyAdminUrl);
		this.metrics = new MetricsCollector(config.hostProcPath, config.projectsRoot, () => this.docker.getContainerCounts());
	}

	getPort(): number {
		return this.boundPort;
	}

	async start(): Promise<{ host: string; port: number }> {
		if (this.httpServer) {
			return { host: this.config.host, port: this.boundPort };
		}

		const wss = new WebSocketServer({ noServer: true });
		this.wss = wss;

		wss.on('connection', (ws: WebSocket) => {
			this.handleWsConnection(ws);
		});

		const server = http.createServer((req, res) => {
			void this.handleHttpRequest(req, res);
		});

		server.on('upgrade', (req, socket, head) => {
			let pathname = '/ws';
			try {
				pathname = new URL(req.url || '/', 'http://localhost').pathname;
			} catch {
				socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
				socket.destroy();
				return;
			}

			if (pathname !== '/ws' && pathname !== '/ws/' && pathname !== '/') {
				socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
				socket.destroy();
				return;
			}

			const auth = verifyWsUpgradeAuth(req, this.config);
			if (!auth.ok) {
				const body = JSON.stringify({ ok: false, error: auth.error });
				socket.write(`HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
				socket.destroy();
				return;
			}

			wss.handleUpgrade(req, socket, head, (ws) => {
				wss.emit('connection', ws, req);
			});
		});

		await new Promise<void>((resolve, reject) => {
			server.once('error', reject);
			server.listen(this.config.port, this.config.host, () => {
				server.off('error', reject);
				resolve();
			});
		});

		this.httpServer = server;
		const addr = server.address() as AddressInfo | null;
		this.boundPort = addr ? addr.port : this.config.port;

		return { host: this.config.host, port: this.boundPort };
	}

	async stop(): Promise<void> {
		if (this.metricsTimer) {
			clearInterval(this.metricsTimer);
			this.metricsTimer = null;
		}

		for (const [ws, streams] of this.clients.entries()) {
			for (const stream of streams.values()) {
				try {
					stream.close();
				} catch {
					// Ignore cleanup errors
				}
			}
			streams.clear();
			try {
				ws.terminate();
			} catch {
				// Ignore close errors
			}
		}
		this.clients.clear();

		if (this.wss) {
			for (const client of this.wss.clients) {
				try {
					client.terminate();
				} catch {
					// Ignore terminate errors
				}
			}
			await new Promise<void>((resolve) => this.wss!.close(() => resolve()));
			this.wss = null;
		}

		if (this.httpServer) {
			const srv = this.httpServer;
			this.httpServer = null;
			srv.closeAllConnections?.();
			await new Promise<void>((resolve) => srv.close(() => resolve()));
		}
		this.boundPort = 0;
	}

	private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
		setCorsHeaders(res);

		if (req.method === 'OPTIONS') {
			res.writeHead(204);
			res.end();
			return;
		}

		let pathname = '/';
		try {
			pathname = new URL(req.url || '/', 'http://localhost').pathname;
		} catch {
			sendJson(res, 400, { ok: false, error: 'Malformed request URL' });
			return;
		}

		if (req.method === 'GET' && pathname === '/health') {
			sendJson(res, 200, {
				ok: true,
				nodeId: this.config.nodeId,
				version: this.config.version,
				timestamp: Date.now(),
			});
			return;
		}

		if (req.method === 'POST' && pathname === '/rpc') {
			if (!verifyHttpBearerAuth(req, this.config)) {
				sendJson(res, 401, { ok: false, error: 'Unauthorized' });
				return;
			}

			let rawBody: unknown;
			try {
				rawBody = await readJsonBody(req);
			} catch (err) {
				const statusCode = (err as { statusCode?: number }).statusCode || 400;
				sendJson(res, statusCode, { ok: false, error: formatErrorMessage(err) });
				return;
			}

			const parsedReq = httpRpcRequestSchema.safeParse(rawBody);
			if (!parsedReq.success) {
				sendJson(res, 400, { ok: false, error: formatErrorMessage(parsedReq.error) });
				return;
			}

			try {
				const result = await this.dispatchRpc(parsedReq.data.method, parsedReq.data.params);
				sendJson(res, 200, { ok: true, result });
			} catch (err) {
				const isClientErr = err instanceof z.ZodError || err instanceof PathEscapeError;
				sendJson(res, isClientErr ? 400 : 500, { ok: false, error: formatErrorMessage(err) });
			}
			return;
		}

		sendJson(res, 404, { ok: false, error: 'Not found' });
	}

	private handleWsConnection(ws: WebSocket): void {
		const clientStreams = new Map<string, ActiveStream>();
		this.clients.set(ws, clientStreams);

		ws.on('message', (raw) => {
			const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : Buffer.from(raw as ArrayBuffer).toString('utf8');
			void this.handleWsMessage(ws, clientStreams, text);
		});

		ws.on('close', () => {
			this.cleanupClient(ws);
		});

		ws.on('error', () => {
			this.cleanupClient(ws);
		});

		this.ensureMetricsLoop();
		void this.sendInitialHandshake(ws);
	}

	private cleanupClient(ws: WebSocket): void {
		const streams = this.clients.get(ws);
		if (streams) {
			for (const stream of streams.values()) {
				try {
					stream.close();
				} catch {
					// Ignore stream close errors
				}
			}
			streams.clear();
			this.clients.delete(ws);
		}

		if (this.clients.size === 0 && this.metricsTimer) {
			clearInterval(this.metricsTimer);
			this.metricsTimer = null;
		}
	}

	private async sendInitialHandshake(ws: WebSocket): Promise<void> {
		try {
			const [capabilities, snapshot] = await Promise.all([this.getCapabilities(), this.collectMetricsSnapshot()]);
			this.sendWs(ws, {
				type: 'hello',
				nodeId: this.config.nodeId,
				version: this.config.version,
				capabilities,
			});
			this.sendWs(ws, {
				type: 'metrics',
				snapshot,
				timestamp: Date.now(),
			});
		} catch (err) {
			console.error('[daemon] Failed initial WS handshake:', err);
		}
	}

	private ensureMetricsLoop(): void {
		if (this.metricsTimer) return;
		this.metricsTimer = setInterval(() => {
			if (this.clients.size === 0) {
				if (this.metricsTimer) {
					clearInterval(this.metricsTimer);
					this.metricsTimer = null;
				}
				return;
			}
			void this.broadcastMetrics();
		}, this.config.metricsIntervalMs);
	}

	private async broadcastMetrics(): Promise<void> {
		try {
			const snapshot = await this.collectMetricsSnapshot();
			const frame: DaemonWsServerMessage = {
				type: 'metrics',
				snapshot,
				timestamp: Date.now(),
			};
			const encoded = JSON.stringify(frame);
			for (const ws of this.clients.keys()) {
				if (ws.readyState === WebSocket.OPEN) {
					ws.send(encoded);
				}
			}
		} catch (err) {
			console.error('[daemon] Failed to broadcast metrics:', err);
		}
	}

	private sendWs(ws: WebSocket, message: DaemonWsServerMessage): void {
		if (ws.readyState === WebSocket.OPEN) {
			ws.send(JSON.stringify(message));
		}
	}

	private closeClientStream(clientStreams: Map<string, ActiveStream>, streamId: string): void {
		const existing = clientStreams.get(streamId);
		if (existing) {
			try {
				existing.close();
			} catch {
				// Ignore close errors
			}
			clientStreams.delete(streamId);
		}
	}

	private async handleWsMessage(ws: WebSocket, clientStreams: Map<string, ActiveStream>, raw: string): Promise<void> {
		let parsedJson: unknown;
		try {
			parsedJson = JSON.parse(raw);
		} catch {
			return;
		}

		// Ensure malformed `rpc` calls still return an `rpc_result` error for their correlation `id`
		if (parsedJson && typeof parsedJson === 'object' && (parsedJson as { type?: unknown }).type === 'rpc') {
			const rawRpc = parsedJson as { id?: unknown; method?: unknown; params?: unknown };
			if (typeof rawRpc.id !== 'string' || !rawRpc.id) return;
			const parsedMsg = daemonWsClientMessageSchema.safeParse(parsedJson);
			if (!parsedMsg.success || parsedMsg.data.type !== 'rpc') {
				this.sendWs(ws, {
					id: rawRpc.id,
					type: 'rpc_result',
					ok: false,
					error: parsedMsg.success ? 'Invalid RPC frame' : formatErrorMessage(parsedMsg.error),
				});
				return;
			}

			try {
				const result = await this.dispatchRpc(parsedMsg.data.method, parsedMsg.data.params, ws);
				this.sendWs(ws, {
					id: parsedMsg.data.id,
					type: 'rpc_result',
					ok: true,
					result,
				});
			} catch (err) {
				this.sendWs(ws, {
					id: parsedMsg.data.id,
					type: 'rpc_result',
					ok: false,
					error: formatErrorMessage(err),
				});
			}
			return;
		}

		const parsed = daemonWsClientMessageSchema.safeParse(parsedJson);
		if (!parsed.success) {
			const streamId = typeof (parsedJson as { streamId?: unknown })?.streamId === 'string' ? ((parsedJson as { streamId: string }).streamId ?? '') : '';
			if (streamId) {
				this.sendWs(ws, { streamId, type: 'stream_end', exitCode: 1, error: formatErrorMessage(parsed.error) });
			}
			return;
		}

		const msg = parsed.data;
		switch (msg.type) {
			case 'logs.open': {
				this.closeClientStream(clientStreams, msg.streamId);
				try {
					const stream = await this.docker.openLogs(msg.params, {
						onData: (chunk) => this.sendWs(ws, { streamId: msg.streamId, type: 'stream_data', chunk }),
						onEnd: (exitCode, error) => {
							clientStreams.delete(msg.streamId);
							this.sendWs(ws, { streamId: msg.streamId, type: 'stream_end', exitCode, error });
						},
					});
					if (ws.readyState !== WebSocket.OPEN || !this.clients.has(ws)) {
						stream.close();
						return;
					}
					clientStreams.set(msg.streamId, stream);
				} catch (err) {
					this.sendWs(ws, { streamId: msg.streamId, type: 'stream_end', exitCode: 1, error: formatErrorMessage(err) });
				}
				return;
			}

			case 'logs.close': {
				this.closeClientStream(clientStreams, msg.streamId);
				return;
			}

			case 'terminal.open': {
				this.closeClientStream(clientStreams, msg.streamId);
				try {
					const callbacks = {
						onData: (chunk: string) => this.sendWs(ws, { streamId: msg.streamId, type: 'stream_data', chunk }),
						onEnd: (exitCode?: number, error?: string) => {
							clientStreams.delete(msg.streamId);
							this.sendWs(ws, { streamId: msg.streamId, type: 'stream_end', exitCode, error });
						},
					};

					let stream: ActiveStream;
					if (msg.params.target) {
						stream =
							msg.params.target.kind === 'project'
								? openProjectTerminal(await this.fsService.ensureProjectDir(msg.params.target.projectSlug), msg.params.cols, msg.params.rows, callbacks)
								: await this.docker.openContainerTerminal(
										{
											projectSlug: msg.params.target.projectSlug,
											serviceSlug: msg.params.target.serviceSlug,
											shell: msg.params.target.shell,
											cols: msg.params.cols,
											rows: msg.params.rows,
										},
										callbacks
									);
					} else if (msg.params.projectSlug && msg.params.serviceSlug) {
						stream = await this.docker.openContainerTerminal(
							{
								projectSlug: msg.params.projectSlug,
								serviceSlug: msg.params.serviceSlug,
								shell: msg.params.shell,
								cols: msg.params.cols,
								rows: msg.params.rows,
							},
							callbacks
						);
					} else if (msg.params.projectSlug) {
						const projectDir = await this.fsService.ensureProjectDir(msg.params.projectSlug);
						stream = openProjectTerminal(projectDir, msg.params.cols, msg.params.rows, callbacks);
					} else {
						throw new Error('terminal.open requires projectSlug');
					}

					if (ws.readyState !== WebSocket.OPEN || !this.clients.has(ws)) {
						stream.close();
						return;
					}
					clientStreams.set(msg.streamId, stream);
				} catch (err) {
					this.sendWs(ws, { streamId: msg.streamId, type: 'stream_end', exitCode: 1, error: formatErrorMessage(err) });
				}
				return;
			}

			case 'terminal.input': {
				clientStreams.get(msg.streamId)?.write?.(msg.data);
				return;
			}

			case 'terminal.resize': {
				clientStreams.get(msg.streamId)?.resize?.(msg.cols, msg.rows);
				return;
			}

			case 'terminal.close': {
				this.closeClientStream(clientStreams, msg.streamId);
				return;
			}
		}
	}

	private async collectMetricsSnapshot(): Promise<HostMetricsSnapshot> {
		const snapshot = await this.metrics.collect();
		this.latestMetricsSnapshot = snapshot;
		return snapshot;
	}

	private async getCapabilities(): Promise<NodeCapabilities> {
		const now = Date.now();
		if (this.cachedCapabilities && this.cachedCapabilities.expiresAt > now) {
			return this.cachedCapabilities.value;
		}
		const [dockerCaps, caddyOk] = await Promise.all([this.docker.probeCapabilities(), this.caddy.isAvailable()]);
		const capabilities: NodeCapabilities = {
			docker: dockerCaps.docker,
			compose: dockerCaps.compose,
			railpack: dockerCaps.railpack,
			caddy: caddyOk,
			pty: true,
			os: `${os.platform()} ${os.release()}`,
			arch: os.arch(),
			hostname: os.hostname(),
			cpuCores: os.cpus().length,
			totalMemoryBytes: os.totalmem(),
			projectsRoot: this.config.projectsRoot,
		};
		this.cachedCapabilities = { value: capabilities, expiresAt: now + CAPABILITIES_TTL_MS };
		return capabilities;
	}

	async dispatchRpc(method: RpcMethod, params: unknown, ws?: WebSocket): Promise<unknown> {
		switch (method) {
			case 'node.info': {
				const [capabilities, metricsSnapshot] = await Promise.all([
					this.getCapabilities(),
					this.latestMetricsSnapshot ? Promise.resolve(this.latestMetricsSnapshot) : this.collectMetricsSnapshot(),
				]);
				return {
					nodeId: this.config.nodeId,
					version: this.config.version,
					capabilities,
					metricsSnapshot,
				};
			}
			case 'node.ping':
				return {
					pong: true,
					nodeId: this.config.nodeId,
					version: this.config.version,
					timestamp: Date.now(),
				};
			case 'node.capabilities':
				return this.getCapabilities();
			case 'project.ensure': {
				const { projectSlug } = z.object({ projectSlug: slugSchema }).parse(params);
				const dir = await this.fsService.ensureProjectDir(projectSlug);
				return { projectSlug, path: dir };
			}
			case 'service.deploy': {
				const spec = serviceDeployParamsSchema.parse(params);
				const streamId = spec.streamId;
				const status = await this.docker.deploy(spec, (chunk) => {
					if (ws && streamId) {
						this.sendWs(ws, { streamId, type: 'stream_data', chunk });
					}
				});
				if (ws && streamId) {
					this.sendWs(ws, { streamId, type: 'stream_end', exitCode: 0 });
				}
				return status;
			}
			case 'service.control': {
				const req = serviceActionParamsSchema.parse(params);
				if (req.action === 'status') {
					return this.docker.status(req);
				}
				return this.docker.control(req.action, req);
			}
			case 'service.start':
				return this.docker.control('start', serviceControlParamsSchema.parse(params));
			case 'service.stop':
				return this.docker.control('stop', serviceControlParamsSchema.parse(params));
			case 'service.restart':
				return this.docker.control('restart', serviceControlParamsSchema.parse(params));
			case 'service.destroy':
				return this.docker.control('destroy', serviceControlParamsSchema.parse(params));
			case 'service.status':
				return this.docker.status(serviceControlParamsSchema.parse(params));
			case 'service.list':
				return this.docker.listManaged();
			case 'proxy.sync': {
				const parsed = proxySyncParamsSchema.parse(params);
				const routes = [...parsed.routes];
				if (this.config.daemonDomain && !routes.some((r) => r.hostname === this.config.daemonDomain)) {
					routes.push({
						id: 'xernerx_daemon',
						hostname: this.config.daemonDomain,
						upstreamHost: '127.0.0.1',
						upstreamPort: this.boundPort || this.config.port,
						pathPrefix: '/',
						tlsMode: 'http01',
					});
				}
				return this.caddy.syncRoutes({ ...parsed, routes });
			}
			case 'ssh.syncKeys': {
				const req = sshKeySyncParamsSchema.parse(params);
				return syncAuthorizedKeysFile(this.config.sshAuthorizedKeysPath, req.keys);
			}
			case 'files.tree':
			case 'files.list':
			case 'fs.list': {
				const req = fileTreeParamsSchema.parse(params ?? {});
				return this.fsService.list(req.projectSlug, req.relativePath, req.includeHidden);
			}
			case 'files.read':
			case 'fs.read': {
				const req = fileReadParamsSchema.parse(params);
				return this.fsService.read(req.projectSlug, req.relativePath);
			}
			case 'files.write':
			case 'fs.write': {
				const req = fileWriteParamsSchema.parse(params);
				return this.fsService.write(req.projectSlug, req.relativePath, req.content);
			}
			case 'files.create':
			case 'fs.create': {
				const req = fileCreateParamsSchema.parse(params);
				return this.fsService.create(req.projectSlug, req.relativePath, req.kind, req.content);
			}
			case 'files.rename':
			case 'fs.rename': {
				const req = fileRenameParamsSchema.parse(params);
				return this.fsService.rename(req.projectSlug, req.fromPath, req.toPath);
			}
			case 'files.delete':
			case 'fs.delete': {
				const req = fileDeleteParamsSchema.parse(params);
				return this.fsService.remove(req.projectSlug, req.relativePath);
			}
			case 'files.search':
			case 'fs.search': {
				const req = fileSearchParamsSchema.parse(params);
				return this.fsService.search(req.projectSlug, req.query, req.maxResults);
			}
		}
	}
}

export { XernerxDaemonServer as XernerxDaemon };
