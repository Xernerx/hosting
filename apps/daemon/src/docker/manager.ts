/** @format */

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import Docker from 'dockerode';
import { PROXY_NETWORK_NAME, buildContainerName, buildProjectNetworkName, type ContainerStatus, type ServiceControlParams, type ServiceDeployParams } from '@xernerx-hosting/protocol';

export interface ActiveStream {
	write?: (data: string) => void;
	resize?: (cols: number, rows: number) => void;
	close: () => void;
}

export interface StreamCallbacks {
	onData: (chunk: string) => void;
	onEnd: (exitCode?: number, error?: string) => void;
}

function splitCommandArgs(command: string): string[] {
	const args: string[] = [];
	let current = '';
	let quote: '"' | "'" | null = null;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (quote) {
			if (ch === quote) quote = null;
			else current += ch;
		} else if (ch === '"' || ch === "'") {
			quote = ch;
		} else if (/\s/.test(ch)) {
			if (current) {
				args.push(current);
				current = '';
			}
		} else {
			current += ch;
		}
	}
	if (current) args.push(current);
	return args;
}

function runCommandStreaming(cmd: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv }, onChunk: (text: string) => void): Promise<number> {
	return new Promise((resolve, reject) => {
		const child = spawn(cmd, args, {
			cwd: options.cwd,
			env: options.env ?? process.env,
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		child.stdout.on('data', (buf: Buffer) => onChunk(buf.toString('utf8')));
		child.stderr.on('data', (buf: Buffer) => onChunk(buf.toString('utf8')));
		child.on('error', reject);
		child.on('close', (code) => resolve(code ?? 1));
	});
}

async function checkBinary(cmd: string, args: string[]): Promise<boolean> {
	return new Promise((resolve) => {
		const child = spawn(cmd, args, { stdio: 'ignore' });
		child.on('error', () => resolve(false));
		child.on('close', (code) => resolve(code === 0));
	});
}

export function demuxDockerStreamChunk(chunk: Buffer): string {
	// Docker non-TTY multiplexed stream frames start with [streamType(1), 0, 0, 0, size(4 BE)]
	if (chunk.length >= 8 && (chunk[0] === 1 || chunk[0] === 2) && chunk[1] === 0 && chunk[2] === 0 && chunk[3] === 0) {
		let offset = 0;
		const parts: string[] = [];
		while (offset + 8 <= chunk.length) {
			const streamType = chunk[offset];
			if (streamType !== 1 && streamType !== 2 && streamType !== 0) break;
			const size = chunk.readUInt32BE(offset + 4);
			const end = offset + 8 + size;
			if (end > chunk.length) {
				parts.push(chunk.subarray(offset + 8).toString('utf8'));
				return parts.join('');
			}
			parts.push(chunk.subarray(offset + 8, end).toString('utf8'));
			offset = end;
		}
		if (parts.length > 0) return parts.join('');
	}
	return chunk.toString('utf8');
}

export class DockerServiceManager {
	private readonly docker: Docker;

	constructor(
		private readonly dockerSocket: string,
		private readonly projectsRoot: string
	) {
		this.docker = process.platform === 'win32' ? new Docker() : new Docker({ socketPath: this.dockerSocket });
	}

	async probeCapabilities(): Promise<{ docker: boolean; compose: boolean; railpack: boolean }> {
		let dockerOk = false;
		try {
			await this.docker.ping();
			dockerOk = true;
		} catch {
			dockerOk = false;
		}
		const [compose, railpack] = await Promise.all([checkBinary('docker', ['compose', 'version']), checkBinary('railpack', ['--version'])]);
		return { docker: dockerOk, compose, railpack };
	}

	async getContainerCounts(): Promise<{ running: number; total: number }> {
		const containers = await this.docker.listContainers({ all: true });
		const running = containers.filter((c) => c.State === 'running').length;
		return { running, total: containers.length };
	}

	async ensureNetwork(name: string): Promise<void> {
		const networks = await this.docker.listNetworks({ filters: { name: [name] } });
		if (networks.some((n) => n.Name === name)) return;
		await this.docker.createNetwork({ Name: name, Driver: 'bridge', CheckDuplicate: true });
	}

	async deploy(params: ServiceDeployParams, onLog: (chunk: string) => void): Promise<ContainerStatus> {
		const isSingleApp = params.serviceSlug === 'app' || params.serviceSlug === params.projectSlug;
		const serviceDir = isSingleApp ? path.join(this.projectsRoot, params.projectSlug) : path.join(this.projectsRoot, params.projectSlug, params.serviceSlug);
		const codeDir = isSingleApp ? serviceDir : path.join(serviceDir, 'code');
		const volumesDir = path.join(serviceDir, isSingleApp ? '.xernerx-volumes' : 'volumes');
		await fs.mkdir(codeDir, { recursive: true });
		await fs.mkdir(volumesDir, { recursive: true });

		await this.ensureNetwork(PROXY_NETWORK_NAME);
		const projectNetwork = buildProjectNetworkName(params.projectSlug);
		await this.ensureNetwork(projectNetwork);

		if (params.source.kind === 'compose') {
			return this.deployCompose(params, serviceDir, onLog);
		}

		let imageToRun: string;
		if (params.source.kind === 'image') {
			imageToRun = params.source.image;
			onLog(`>>> Pulling Docker image ${imageToRun}...\n`);
			await this.pullImage(imageToRun, params.source.registryUsername, params.source.registryPassword, onLog);
		} else if (params.source.kind === 'git-dockerfile') {
			await this.syncGitRepo(params.source.repoUrl, params.source.branch, codeDir, params.source.gitToken, onLog);
			imageToRun = `xernerx/${params.projectSlug}-${params.serviceSlug}:latest`;
			const contextPath = path.resolve(codeDir, params.source.contextDir || '.');
			const dockerfilePath = path.resolve(contextPath, params.source.dockerfilePath || 'Dockerfile');
			onLog(`>>> Building Dockerfile (${dockerfilePath}) -> ${imageToRun}...\n`);
			const buildArgs: string[] = ['buildx', 'build', '--load', '-t', imageToRun, '-f', dockerfilePath];
			for (const [k, v] of Object.entries(params.env)) {
				buildArgs.push('--build-arg', `${k}=${v}`);
			}
			buildArgs.push(contextPath);
			const code = await runCommandStreaming('docker', buildArgs, { cwd: codeDir }, onLog);
			if (code !== 0) {
				throw new Error(`Docker build failed with exit code ${code}`);
			}
		} else {
			await this.syncGitRepo(params.source.repoUrl, params.source.branch, codeDir, params.source.gitToken, onLog);
			imageToRun = `xernerx/${params.projectSlug}-${params.serviceSlug}:latest`;
			const rootDir = path.resolve(codeDir, params.source.rootDir || '.');
			const planFile = path.join(serviceDir, 'railpack-plan.json');
			onLog(`>>> Generating Railpack build plan in ${rootDir}...\n`);
			const prepCode = await runCommandStreaming('railpack', ['prepare', rootDir, '--plan-out', planFile], { cwd: rootDir }, onLog);
			if (prepCode !== 0) {
				throw new Error(`Railpack prepare failed with exit code ${prepCode}`);
			}
			onLog(`>>> Building image with Railpack BuildKit frontend -> ${imageToRun}...\n`);
			const buildArgs = ['buildx', 'build', '--load', '--build-arg', 'BUILDKIT_SYNTAX=ghcr.io/railwayapp/railpack-frontend', '-f', planFile, '-t', imageToRun, rootDir];
			const code = await runCommandStreaming('docker', buildArgs, { cwd: rootDir }, onLog);
			if (code !== 0) {
				throw new Error(`Railpack BuildKit build failed with exit code ${code}`);
			}
		}

		const containerName = buildContainerName(params.projectSlug, params.serviceSlug);
		onLog(`>>> Replacing container ${containerName}...\n`);
		await this.removeContainerIfExists(containerName);

		const binds: string[] = [];
		for (const mount of params.mounts) {
			if (mount.type === 'volume') {
				const hostVolumePath = path.join(volumesDir, mount.name);
				await fs.mkdir(hostVolumePath, { recursive: true });
				binds.push(`${hostVolumePath}:${mount.mountPath}${mount.readOnly ? ':ro' : ''}`);
			} else {
				binds.push(`${mount.hostPath}:${mount.mountPath}${mount.readOnly ? ':ro' : ''}`);
			}
		}

		const exposedPorts: Record<string, Record<string, never>> = {};
		const portBindings: Record<string, Array<{ HostPort: string }>> = {};
		for (const p of params.ports) {
			const key = `${p.containerPort}/${p.protocol}`;
			exposedPorts[key] = {};
			portBindings[key] = [{ HostPort: String(p.hostPort) }];
		}

		const envList = Object.entries(params.env).map(([k, v]) => `${k}=${v}`);
		const restartName = params.restartPolicy === 'no' ? '' : params.restartPolicy;

		const container = await this.docker.createContainer({
			name: containerName,
			Image: imageToRun,
			Env: envList,
			Cmd: params.command ? splitCommandArgs(params.command) : undefined,
			ExposedPorts: Object.keys(exposedPorts).length > 0 ? exposedPorts : undefined,
			Labels: {
				'xernerx.managed': 'true',
				'xernerx.project': params.projectSlug,
				'xernerx.service': params.serviceSlug,
			},
			HostConfig: {
				Binds: binds,
				PortBindings: Object.keys(portBindings).length > 0 ? portBindings : undefined,
				RestartPolicy: {
					Name: restartName,
					MaximumRetryCount: restartName === 'on-failure' ? 5 : 0,
				},
				NetworkMode: projectNetwork,
			},
		});

		const proxyNet = this.docker.getNetwork(PROXY_NETWORK_NAME);
		await proxyNet.connect({
			Container: container.id,
			EndpointConfig: {
				Aliases: [containerName],
			},
		});

		await container.start();
		onLog(`>>> Container ${containerName} started successfully.\n`);
		return this.status({ projectSlug: params.projectSlug, serviceSlug: params.serviceSlug, sourceKind: params.source.kind });
	}

	private async deployCompose(params: ServiceDeployParams, serviceDir: string, onLog: (chunk: string) => void): Promise<ContainerStatus> {
		if (params.source.kind !== 'compose') throw new Error('Expected compose source');
		const composeFile = path.join(serviceDir, 'compose.yml');
		const envFile = path.join(serviceDir, '.env');
		await fs.writeFile(composeFile, params.source.composeYaml, 'utf8');
		const envContent = Object.entries(params.env)
			.map(([k, v]) => `${k}=${JSON.stringify(v)}`)
			.join('\n');
		await fs.writeFile(envFile, envContent, 'utf8');

		const projectName = buildContainerName(params.projectSlug, params.serviceSlug);
		onLog(`>>> Running docker compose up (${projectName})...\n`);
		const code = await runCommandStreaming(
			'docker',
			['compose', '-p', projectName, '-f', composeFile, '--env-file', envFile, 'up', '-d', '--build', '--remove-orphans'],
			{ cwd: serviceDir },
			onLog
		);
		if (code !== 0) {
			throw new Error(`docker compose up failed with exit code ${code}`);
		}
		onLog(`>>> Compose stack ${projectName} is up.\n`);
		return this.status({ projectSlug: params.projectSlug, serviceSlug: params.serviceSlug, sourceKind: 'compose' });
	}

	private async syncGitRepo(repoUrl: string, branch: string, targetDir: string, gitToken: string | undefined, onLog: (chunk: string) => void): Promise<void> {
		const authArgs: string[] = [];
		if (gitToken) {
			const encoded = Buffer.from(`x-access-token:${gitToken}`, 'utf8').toString('base64');
			if (repoUrl.includes('github.com')) {
				authArgs.push('-c', `http.https://github.com/.extraheader=AUTHORIZATION: basic ${encoded}`);
			} else {
				authArgs.push('-c', `http.extraheader=AUTHORIZATION: basic ${encoded}`);
			}
		}

		const gitDirExists = await fs
			.stat(path.join(targetDir, '.git'))
			.then(() => true)
			.catch(() => false);

		if (!gitDirExists) {
			onLog(`>>> Cloning ${repoUrl} (branch: ${branch}, submodules enabled)...\n`);
			const entries = await fs.readdir(targetDir);
			for (const entry of entries) {
				if (entry === '.xernerx-volumes') continue;
				await fs.rm(path.join(targetDir, entry), { recursive: true, force: true });
			}
			const tempCloneDir = `${targetDir}.clone-${Date.now()}`;
			const code = await runCommandStreaming(
				'git',
				[...authArgs, 'clone', '--recurse-submodules', '--shallow-submodules', '--depth', '1', '--branch', branch, repoUrl, tempCloneDir],
				{},
				onLog
			);
			if (code !== 0) {
				await fs.rm(tempCloneDir, { recursive: true, force: true }).catch(() => {});
				throw new Error(`git clone failed with exit code ${code}`);
			}
			for (const clonedEntry of await fs.readdir(tempCloneDir)) {
				await fs.rename(path.join(tempCloneDir, clonedEntry), path.join(targetDir, clonedEntry));
			}
			await fs.rm(tempCloneDir, { recursive: true, force: true }).catch(() => {});
		} else {
			onLog(`>>> Fetching latest ${branch} from ${repoUrl}...\n`);
			await runCommandStreaming('git', ['remote', 'set-url', 'origin', repoUrl], { cwd: targetDir }, onLog);
			const fetchCode = await runCommandStreaming('git', [...authArgs, 'fetch', '--depth', '1', 'origin', branch], { cwd: targetDir }, onLog);
			if (fetchCode !== 0) throw new Error(`git fetch failed with exit code ${fetchCode}`);
			const resetCode = await runCommandStreaming('git', ['reset', '--hard', 'FETCH_HEAD'], { cwd: targetDir }, onLog);
			if (resetCode !== 0) throw new Error(`git reset failed with exit code ${resetCode}`);

			const hasSubmodules = await fs
				.stat(path.join(targetDir, '.gitmodules'))
				.then(() => true)
				.catch(() => false);
			if (hasSubmodules) {
				onLog('>>> Updating Git submodules...\n');
				const subCode = await runCommandStreaming('git', [...authArgs, 'submodule', 'update', '--init', '--recursive', '--depth', '1'], { cwd: targetDir }, onLog);
				if (subCode !== 0) throw new Error(`git submodule update failed with exit code ${subCode}`);
			}
		}
	}

	private async pullImage(image: string, username: string | undefined, password: string | undefined, onLog: (chunk: string) => void): Promise<void> {
		const authconfig = username && password ? { username, password } : undefined;
		const stream = await this.docker.pull(image, { authconfig });
		await new Promise<void>((resolve, reject) => {
			this.docker.modem.followProgress(
				stream,
				(err) => (err ? reject(err) : resolve()),
				(event: { status?: string; id?: string; progress?: string }) => {
					if (event.status) {
						onLog(`${event.id ? `[${event.id}] ` : ''}${event.status}${event.progress ? ` ${event.progress}` : ''}\n`);
					}
				}
			);
		});
	}

	private async removeContainerIfExists(containerName: string): Promise<void> {
		const existing = this.docker.getContainer(containerName);
		try {
			await existing.stop({ t: 10 }).catch(() => {});
			await existing.remove({ force: true });
		} catch (err) {
			const statusCode = (err as { statusCode?: number }).statusCode;
			if (statusCode !== 404) throw err;
		}
	}

	async control(action: 'start' | 'stop' | 'restart' | 'destroy', params: ServiceControlParams): Promise<ContainerStatus> {
		const name = buildContainerName(params.projectSlug, params.serviceSlug);
		if (params.sourceKind === 'compose') {
			const isSingleApp = params.serviceSlug === 'app' || params.serviceSlug === params.projectSlug;
			const serviceDir = isSingleApp ? path.join(this.projectsRoot, params.projectSlug) : path.join(this.projectsRoot, params.projectSlug, params.serviceSlug);
			const composeFile = path.join(serviceDir, 'compose.yml');
			const cmdArgs = action === 'destroy' ? ['compose', '-p', name, '-f', composeFile, 'down', '--remove-orphans'] : ['compose', '-p', name, '-f', composeFile, action];
			await runCommandStreaming('docker', cmdArgs, { cwd: serviceDir }, () => {});
			return this.status(params);
		}

		const container = this.docker.getContainer(name);
		if (action === 'start') await container.start();
		else if (action === 'stop') await container.stop({ t: 10 });
		else if (action === 'restart') await container.restart({ t: 10 });
		else if (action === 'destroy') await this.removeContainerIfExists(name);
		return this.status(params);
	}

	async status(params: ServiceControlParams): Promise<ContainerStatus> {
		const name = buildContainerName(params.projectSlug, params.serviceSlug);
		if (params.sourceKind === 'compose') {
			const list = await this.docker.listContainers({
				all: true,
				filters: { label: [`com.docker.compose.project=${name}`] },
			});
			if (list.length === 0) {
				return { projectSlug: params.projectSlug, serviceSlug: params.serviceSlug, state: 'missing', statusText: 'Not deployed' };
			}
			const runningCount = list.filter((c) => c.State === 'running').length;
			return {
				projectSlug: params.projectSlug,
				serviceSlug: params.serviceSlug,
				containerId: list[0].Id.slice(0, 12),
				state: runningCount > 0 ? 'running' : 'stopped',
				statusText: `${runningCount}/${list.length} containers running`,
			};
		}

		try {
			const info = await this.docker.getContainer(name).inspect();
			const rawState = info.State?.Status || 'exited';
			const state = rawState === 'running' ? 'running' : rawState === 'restarting' ? 'restarting' : rawState === 'dead' ? 'dead' : rawState === 'exited' ? 'exited' : 'stopped';
			return {
				projectSlug: params.projectSlug,
				serviceSlug: params.serviceSlug,
				containerId: info.Id.slice(0, 12),
				state,
				statusText: info.State?.Running ? `Up since ${info.State.StartedAt}` : rawState,
			};
		} catch (err) {
			if ((err as { statusCode?: number }).statusCode === 404) {
				return { projectSlug: params.projectSlug, serviceSlug: params.serviceSlug, state: 'missing', statusText: 'Not deployed' };
			}
			throw err;
		}
	}

	async listManaged(): Promise<ContainerStatus[]> {
		const containers = await this.docker.listContainers({
			all: true,
			filters: { label: ['xernerx.managed=true'] },
		});
		return containers.map((c) => ({
			projectSlug: c.Labels['xernerx.project'] || 'unknown',
			serviceSlug: c.Labels['xernerx.service'] || c.Names[0]?.replace(/^\//, '') || 'unknown',
			containerId: c.Id.slice(0, 12),
			state: c.State === 'running' ? 'running' : c.State === 'restarting' ? 'restarting' : 'stopped',
			statusText: c.Status,
		}));
	}

	async openLogs(params: { projectSlug: string; serviceSlug: string; sourceKind: string; tail: number }, callbacks: StreamCallbacks): Promise<ActiveStream> {
		const name = buildContainerName(params.projectSlug, params.serviceSlug);
		if (params.sourceKind === 'compose') {
			const isSingleApp = params.serviceSlug === 'app' || params.serviceSlug === params.projectSlug;
			const serviceDir = isSingleApp ? path.join(this.projectsRoot, params.projectSlug) : path.join(this.projectsRoot, params.projectSlug, params.serviceSlug);
			const composeFile = path.join(serviceDir, 'compose.yml');
			const child = spawn('docker', ['compose', '-p', name, '-f', composeFile, 'logs', '-f', '--tail', String(params.tail)], {
				cwd: serviceDir,
				stdio: ['ignore', 'pipe', 'pipe'],
			});
			child.stdout.on('data', (buf: Buffer) => callbacks.onData(buf.toString('utf8')));
			child.stderr.on('data', (buf: Buffer) => callbacks.onData(buf.toString('utf8')));
			child.on('close', (code) => callbacks.onEnd(code ?? 0));
			child.on('error', (err) => callbacks.onEnd(1, err.message));
			return {
				close: () => {
					child.kill('SIGTERM');
				},
			};
		}

		const container = this.docker.getContainer(name);
		const stream = await container.logs({
			follow: true,
			stdout: true,
			stderr: true,
			tail: params.tail,
			timestamps: true,
		});
		stream.on('data', (chunk: Buffer) => {
			callbacks.onData(demuxDockerStreamChunk(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
		});
		stream.on('end', () => callbacks.onEnd(0));
		stream.on('error', (err: Error) => callbacks.onEnd(1, err.message));
		return {
			close: () => {
				if ('destroy' in stream && typeof stream.destroy === 'function') {
					stream.destroy();
				}
			},
		};
	}

	async openContainerTerminal(params: { projectSlug: string; serviceSlug: string; shell?: string; cols: number; rows: number }, callbacks: StreamCallbacks): Promise<ActiveStream> {
		const name = buildContainerName(params.projectSlug, params.serviceSlug);
		const container = this.docker.getContainer(name);
		const cmd = params.shell ? [params.shell] : ['/bin/sh', '-c', 'command -v bash >/dev/null 2>&1 && exec bash || exec sh'];
		const exec = await container.exec({
			Cmd: cmd,
			AttachStdin: true,
			AttachStdout: true,
			AttachStderr: true,
			Tty: true,
		});
		const stream = await exec.start({ hijack: true, stdin: true, Tty: true });
		await exec.resize({ w: params.cols, h: params.rows }).catch(() => {});

		stream.on('data', (chunk: Buffer) => {
			callbacks.onData(chunk.toString('utf8'));
		});
		stream.on('end', () => callbacks.onEnd(0));
		stream.on('error', (err: Error) => callbacks.onEnd(1, err.message));

		return {
			write: (data: string) => {
				stream.write(data);
			},
			resize: (cols: number, rows: number) => {
				exec.resize({ w: cols, h: rows }).catch(() => {});
			},
			close: () => {
				stream.end();
				stream.destroy();
			},
		};
	}
}
