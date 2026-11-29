/** @format */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function loadDotEnvFiles(targetEnv: NodeJS.ProcessEnv): void {
	const moduleDir = path.dirname(fileURLToPath(import.meta.url));
	const candidates = [path.resolve(process.cwd(), '.env'), path.resolve(process.cwd(), '../../.env'), path.resolve(moduleDir, '../../../.env')];
	for (const envPath of candidates) {
		if (!fs.existsSync(envPath)) continue;
		try {
			const content = fs.readFileSync(envPath, 'utf8');
			for (const rawLine of content.split(/\r?\n/)) {
				const line = rawLine.trim();
				if (!line || line.startsWith('#')) continue;
				const eq = line.indexOf('=');
				if (eq <= 0) continue;
				const key = line.slice(0, eq).trim();
				const val = line
					.slice(eq + 1)
					.trim()
					.replace(/^['"]|['"]$/g, '');
				if (key && targetEnv[key] === undefined) {
					targetEnv[key] = val;
				}
			}
		} catch {}
	}
}

export interface DaemonConfig {
	port: number;
	host: string;
	nodeId: string;
	nodeSecret: string;
	daemonDomain?: string;
	projectsRoot: string;
	caddyAdminUrl: string;
	dockerSocket: string;
	sshAuthorizedKeysPath: string;
	hostProcPath: string;
	metricsIntervalMs: number;
	version: string;
}

export function loadDaemonConfig(env: NodeJS.ProcessEnv = process.env): DaemonConfig {
	if (env === process.env) {
		loadDotEnvFiles(env);
	}
	const rawInterval = Number(env.METRICS_INTERVAL_MS || 2000);
	return {
		port: Number(env.DAEMON_PORT || env.PORT || 8090),
		host: env.DAEMON_HOST || '0.0.0.0',
		nodeId: env.NODE_ID || 'local-node',
		nodeSecret: env.NODE_SECRET || env.NODE_TOKEN || '',
		daemonDomain: env.DAEMON_DOMAIN?.trim() || undefined,
		projectsRoot: path.resolve(env.PROJECTS_ROOT || (process.platform === 'win32' ? './data/projects' : '/opt/xernerx/projects')),
		caddyAdminUrl: (env.CADDY_ADMIN_URL || 'http://127.0.0.1:2019').replace(/\/+$/, ''),
		dockerSocket: env.DOCKER_SOCKET || '/var/run/docker.sock',
		sshAuthorizedKeysPath: env.SSH_AUTHORIZED_KEYS_PATH || (process.platform === 'win32' ? './data/authorized_keys' : '/host/ssh/authorized_keys'),
		hostProcPath: env.HOST_PROC_PATH || '/proc',
		metricsIntervalMs: Number.isFinite(rawInterval) && rawInterval > 0 ? rawInterval : 2000,
		version: '0.1.0',
	};
}
