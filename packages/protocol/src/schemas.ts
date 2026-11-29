/** @format */

import { z } from 'zod';

export const slugSchema = z
	.string()
	.min(1)
	.max(48)
	.regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/, 'Slug must contain lowercase letters, numbers, and hyphens only');

export const nodeCapabilitiesSchema = z.object({
	docker: z.boolean(),
	compose: z.boolean(),
	railpack: z.boolean(),
	caddy: z.boolean(),
	pty: z.boolean(),
	os: z.string(),
	arch: z.string(),
	hostname: z.string(),
	cpuCores: z.number().int().nonnegative(),
	totalMemoryBytes: z.number().nonnegative(),
	projectsRoot: z.string(),
});

export type NodeCapabilities = z.infer<typeof nodeCapabilitiesSchema>;

export const hostMetricsSnapshotSchema = z.object({
	cpuPercent: z.number().min(0).max(100),
	loadAvg: z.tuple([z.number(), z.number(), z.number()]),
	memoryUsedBytes: z.number().nonnegative(),
	memoryTotalBytes: z.number().nonnegative(),
	diskUsedBytes: z.number().nonnegative(),
	diskTotalBytes: z.number().nonnegative(),
	netRxBytesPerSec: z.number().nonnegative(),
	netTxBytesPerSec: z.number().nonnegative(),
	containersRunning: z.number().int().nonnegative(),
	containersTotal: z.number().int().nonnegative(),
	uptimeSeconds: z.number().nonnegative(),
});

export type HostMetricsSnapshot = z.infer<typeof hostMetricsSnapshotSchema>;

export const mountSpecSchema = z.discriminatedUnion('type', [
	z.object({
		type: z.literal('volume'),
		name: slugSchema,
		mountPath: z.string().min(1).startsWith('/'),
		readOnly: z.boolean().optional(),
	}),
	z.object({
		type: z.literal('bind'),
		hostPath: z.string().min(1).startsWith('/'),
		mountPath: z.string().min(1).startsWith('/'),
		readOnly: z.boolean().optional(),
	}),
]);

export type MountSpec = z.infer<typeof mountSpecSchema>;

export const portMappingSchema = z.object({
	hostPort: z.number().int().min(1).max(65535),
	containerPort: z.number().int().min(1).max(65535),
	protocol: z.enum(['tcp', 'udp']).default('tcp'),
});

export type PortMapping = z.infer<typeof portMappingSchema>;

export const serviceSourceSchema = z.discriminatedUnion('kind', [
	z.object({
		kind: z.literal('image'),
		image: z.string().min(1),
		registryUsername: z.string().optional(),
		registryPassword: z.string().optional(),
	}),
	z.object({
		kind: z.literal('git-dockerfile'),
		repoUrl: z.string().min(1),
		branch: z.string().min(1).default('main'),
		dockerfilePath: z.string().min(1).default('Dockerfile'),
		contextDir: z.string().min(1).default('.'),
		gitToken: z.string().optional(),
	}),
	z.object({
		kind: z.literal('git-railpack'),
		repoUrl: z.string().min(1),
		branch: z.string().min(1).default('main'),
		rootDir: z.string().min(1).default('.'),
		gitToken: z.string().optional(),
	}),
	z.object({
		kind: z.literal('compose'),
		composeYaml: z.string().min(1),
	}),
]);

export type ServiceSource = z.infer<typeof serviceSourceSchema>;

export const serviceDeployParamsSchema = z.object({
	deploymentId: z.string().min(1).default('deploy'),
	streamId: z.string().min(1).optional(),
	projectSlug: slugSchema,
	serviceSlug: slugSchema,
	source: serviceSourceSchema,
	env: z.record(z.string(), z.string()).default({}),
	mounts: z.array(mountSpecSchema).default([]),
	ports: z.array(portMappingSchema).default([]),
	command: z.string().optional(),
	restartPolicy: z.enum(['always', 'unless-stopped', 'on-failure', 'no']).default('unless-stopped'),
});

export type ServiceDeployParams = z.infer<typeof serviceDeployParamsSchema>;

export const serviceControlParamsSchema = z.object({
	projectSlug: slugSchema,
	serviceSlug: slugSchema,
	sourceKind: z.enum(['image', 'git-dockerfile', 'git-railpack', 'compose']).default('image'),
});

export type ServiceControlParams = z.infer<typeof serviceControlParamsSchema>;

export const serviceActionParamsSchema = serviceControlParamsSchema.extend({
	action: z.enum(['start', 'stop', 'restart', 'destroy', 'status']),
});

export type ServiceActionParams = z.infer<typeof serviceActionParamsSchema>;

export const containerStatusSchema = z.object({
	projectSlug: z.string(),
	serviceSlug: z.string(),
	containerId: z.string().optional(),
	state: z.enum(['running', 'stopped', 'restarting', 'exited', 'dead', 'missing']),
	statusText: z.string(),
	cpuPercent: z.number().optional(),
	memoryBytes: z.number().optional(),
});

export type ContainerStatus = z.infer<typeof containerStatusSchema>;

export const domainRouteSpecSchema = z.object({
	id: z.string().min(1),
	hostname: z.string().min(1),
	upstreamHost: z.string().min(1),
	upstreamPort: z.number().int().min(1).max(65535),
	pathPrefix: z.string().default('/'),
	tlsMode: z.enum(['http01', 'cloudflare-dns01', 'none']).default('http01'),
});

export type DomainRouteSpec = z.infer<typeof domainRouteSpecSchema>;

export const proxySyncParamsSchema = z.object({
	routes: z.array(domainRouteSpecSchema),
	cloudflareApiToken: z.string().optional(),
	cloudflareSubjects: z.array(z.string()).default([]),
});

export type ProxySyncParams = z.infer<typeof proxySyncParamsSchema>;

export const fileEntrySchema = z.object({
	name: z.string(),
	path: z.string(),
	type: z.enum(['file', 'directory']),
	size: z.number().nonnegative(),
	modifiedAt: z.string(),
});

export type FileEntry = z.infer<typeof fileEntrySchema>;

export const fileTreeParamsSchema = z
	.object({
		projectSlug: slugSchema,
		relativePath: z.string().optional(),
		path: z.string().optional(),
		includeHidden: z.boolean().default(true),
	})
	.transform((val) => ({
		projectSlug: val.projectSlug,
		relativePath: val.relativePath ?? val.path ?? '',
		includeHidden: val.includeHidden,
	}));

export const fileReadParamsSchema = z
	.object({
		projectSlug: slugSchema,
		relativePath: z.string().optional(),
		path: z.string().optional(),
	})
	.superRefine((val, ctx) => {
		const target = val.relativePath ?? val.path;
		if (!target || target.length < 1) {
			ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'relativePath or path is required' });
		}
	})
	.transform((val) => ({
		projectSlug: val.projectSlug,
		relativePath: (val.relativePath ?? val.path)!,
	}));

export const fileWriteParamsSchema = z
	.object({
		projectSlug: slugSchema,
		relativePath: z.string().optional(),
		path: z.string().optional(),
		content: z.string(),
	})
	.superRefine((val, ctx) => {
		const target = val.relativePath ?? val.path;
		if (!target || target.length < 1) {
			ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'relativePath or path is required' });
		}
	})
	.transform((val) => ({
		projectSlug: val.projectSlug,
		relativePath: (val.relativePath ?? val.path)!,
		content: val.content,
	}));

export const fileCreateParamsSchema = z
	.object({
		projectSlug: slugSchema,
		relativePath: z.string().optional(),
		path: z.string().optional(),
		kind: z.enum(['file', 'directory']).optional(),
		type: z.enum(['file', 'directory']).optional(),
		content: z.string().optional(),
	})
	.superRefine((val, ctx) => {
		const target = val.relativePath ?? val.path;
		if (!target || target.length < 1) {
			ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'relativePath or path is required' });
		}
	})
	.transform((val) => ({
		projectSlug: val.projectSlug,
		relativePath: (val.relativePath ?? val.path)!,
		kind: val.kind ?? val.type ?? ('file' as const),
		content: val.content,
	}));

export const fileRenameParamsSchema = z
	.object({
		projectSlug: slugSchema,
		fromPath: z.string().optional(),
		from: z.string().optional(),
		oldPath: z.string().optional(),
		toPath: z.string().optional(),
		to: z.string().optional(),
		newPath: z.string().optional(),
	})
	.superRefine((val, ctx) => {
		const fromPath = val.fromPath ?? val.from ?? val.oldPath;
		const toPath = val.toPath ?? val.to ?? val.newPath;
		if (!fromPath || fromPath.length < 1) {
			ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'fromPath is required' });
		}
		if (!toPath || toPath.length < 1) {
			ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'toPath is required' });
		}
	})
	.transform((val) => ({
		projectSlug: val.projectSlug,
		fromPath: (val.fromPath ?? val.from ?? val.oldPath)!,
		toPath: (val.toPath ?? val.to ?? val.newPath)!,
	}));

export const fileDeleteParamsSchema = z
	.object({
		projectSlug: slugSchema,
		relativePath: z.string().optional(),
		path: z.string().optional(),
	})
	.superRefine((val, ctx) => {
		const target = val.relativePath ?? val.path;
		if (!target || target.length < 1) {
			ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'relativePath or path is required' });
		}
	})
	.transform((val) => ({
		projectSlug: val.projectSlug,
		relativePath: (val.relativePath ?? val.path)!,
	}));

export const fileSearchParamsSchema = z.object({
	projectSlug: slugSchema,
	query: z.string().min(1),
	maxResults: z.number().int().min(1).max(200).default(50),
});

export const logStreamParamsSchema = z.object({
	projectSlug: slugSchema,
	serviceSlug: slugSchema,
	sourceKind: z.enum(['image', 'git-dockerfile', 'git-railpack', 'compose']).default('image'),
	tail: z.number().int().min(1).max(5000).default(200),
});

export type LogStreamParams = z.infer<typeof logStreamParamsSchema>;

export const terminalOpenParamsSchema = z.object({
	projectSlug: slugSchema.optional(),
	serviceSlug: slugSchema.optional(),
	shell: z.string().optional(),
	target: z
		.discriminatedUnion('kind', [
			z.object({
				kind: z.literal('project'),
				projectSlug: slugSchema,
			}),
			z.object({
				kind: z.literal('container'),
				projectSlug: slugSchema,
				serviceSlug: slugSchema,
				shell: z.string().optional(),
			}),
		])
		.optional(),
	cols: z.number().int().min(10).max(500).default(120),
	rows: z.number().int().min(5).max(200).default(30),
});

export type TerminalOpenParams = z.infer<typeof terminalOpenParamsSchema>;

export const sshKeySyncParamsSchema = z.object({
	keys: z.array(
		z.object({
			label: z.string(),
			publicKey: z.string().min(10),
		})
	),
});

export type SshKeySyncParams = z.infer<typeof sshKeySyncParamsSchema>;

export const daemonTicketPayloadSchema = z
	.object({
		nodeId: z.string().min(1),
		userId: z.string().min(1),
		exp: z.number().finite().positive(),
	})
	.passthrough();

export type DaemonTicketPayload = z.infer<typeof daemonTicketPayloadSchema>;
