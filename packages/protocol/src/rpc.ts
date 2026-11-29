/** @format */

import { z } from 'zod';
import { hostMetricsSnapshotSchema, logStreamParamsSchema, nodeCapabilitiesSchema, terminalOpenParamsSchema } from './schemas.js';

export const rpcMethodSchema = z.enum([
	'node.info',
	'node.ping',
	'node.capabilities',
	'project.ensure',
	'service.deploy',
	'service.control',
	'service.start',
	'service.stop',
	'service.restart',
	'service.destroy',
	'service.status',
	'service.list',
	'proxy.sync',
	'ssh.syncKeys',
	'files.tree',
	'files.list',
	'files.read',
	'files.write',
	'files.create',
	'files.rename',
	'files.delete',
	'files.search',
	'fs.list',
	'fs.read',
	'fs.write',
	'fs.create',
	'fs.rename',
	'fs.delete',
	'fs.search',
]);

export type RpcMethod = z.infer<typeof rpcMethodSchema>;

export const httpRpcRequestSchema = z.object({
	method: rpcMethodSchema,
	params: z.unknown().optional(),
});

export type HttpRpcRequest = z.infer<typeof httpRpcRequestSchema>;

export const httpRpcResponseSchema = z.union([
	z.object({
		ok: z.literal(true),
		result: z.unknown(),
	}),
	z.object({
		ok: z.literal(false),
		error: z.string(),
	}),
]);

export type HttpRpcResponse = z.infer<typeof httpRpcResponseSchema>;

export const daemonWsClientMessageSchema = z.discriminatedUnion('type', [
	z.object({
		id: z.string().min(1),
		type: z.literal('rpc'),
		method: rpcMethodSchema,
		params: z.unknown().optional(),
	}),
	z.object({
		streamId: z.string().min(1),
		type: z.literal('logs.open'),
		params: logStreamParamsSchema,
	}),
	z.object({
		streamId: z.string().min(1),
		type: z.literal('logs.close'),
	}),
	z.object({
		streamId: z.string().min(1),
		type: z.literal('terminal.open'),
		params: terminalOpenParamsSchema,
	}),
	z.object({
		streamId: z.string().min(1),
		type: z.literal('terminal.input'),
		data: z.string(),
	}),
	z.object({
		streamId: z.string().min(1),
		type: z.literal('terminal.resize'),
		cols: z.number().int().min(10).max(500),
		rows: z.number().int().min(5).max(200),
	}),
	z.object({
		streamId: z.string().min(1),
		type: z.literal('terminal.close'),
	}),
]);

export type DaemonWsClientMessage = z.infer<typeof daemonWsClientMessageSchema>;

export const daemonWsServerMessageSchema = z.union([
	z.object({
		type: z.literal('hello'),
		nodeId: z.string().min(1),
		version: z.string(),
		capabilities: nodeCapabilitiesSchema,
	}),
	z.object({
		type: z.literal('metrics'),
		snapshot: hostMetricsSnapshotSchema,
		timestamp: z.number().optional(),
	}),
	z.object({
		id: z.string().min(1),
		type: z.literal('rpc_result'),
		ok: z.literal(true),
		result: z.unknown(),
	}),
	z.object({
		id: z.string().min(1),
		type: z.literal('rpc_result'),
		ok: z.literal(false),
		error: z.string(),
	}),
	z.object({
		streamId: z.string().min(1),
		type: z.literal('stream_data'),
		chunk: z.string(),
	}),
	z.object({
		streamId: z.string().min(1),
		type: z.literal('stream_end'),
		exitCode: z.number().optional(),
		error: z.string().optional(),
	}),
]);

export type DaemonWsServerMessage = z.infer<typeof daemonWsServerMessageSchema>;

export function buildContainerName(projectSlug: string, serviceSlug: string): string {
	return `xernerx_${projectSlug}_${serviceSlug}`;
}

export function buildProjectNetworkName(projectSlug: string): string {
	return `xernerx_net_${projectSlug}`;
}

export const PROXY_NETWORK_NAME = 'xernerx_proxy';

export function buildSshHostAlias(nodeSlug: string): string {
	return `xernerx-${nodeSlug}`;
}

export function buildRemoteWorkspaceUri(editor: 'vscode' | 'vscode-insiders' | 'cursor', nodeSlug: string, projectsRoot: string, projectSlug: string): string {
	const posixRoot = projectsRoot.replace(/\\/g, '/').replace(/\/+$/, '');
	const leadingRoot = posixRoot.startsWith('/') ? posixRoot : `/${posixRoot}`;
	const hostAlias = buildSshHostAlias(nodeSlug);
	return `${editor}://vscode-remote/ssh-remote+${hostAlias}${leadingRoot}/${projectSlug}`;
}
