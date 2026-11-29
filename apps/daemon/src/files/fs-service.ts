/** @format */

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import type { FileEntry } from '@xernerx-hosting/protocol';

const MAX_EDITABLE_BYTES = 5 * 1024 * 1024;
const DEFAULT_IGNORED_SEARCH_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', '.cache']);

export class PathEscapeError extends Error {
	readonly code = 'PATH_ESCAPE';
	constructor(message = 'Path escapes project root') {
		super(message);
		this.name = 'PathEscapeError';
	}
}

export class ProjectFsService {
	constructor(private readonly projectsRoot: string) {}

	async ensureProjectDir(projectSlug: string): Promise<string> {
		this.assertValidSlug(projectSlug);
		const root = path.resolve(this.projectsRoot);
		await fs.mkdir(root, { recursive: true });
		const projectDir = path.join(root, projectSlug);
		await fs.mkdir(projectDir, { recursive: true });
		return projectDir;
	}

	async resolveProjectPath(projectSlug: string, relativePath: string): Promise<{ projectRealRoot: string; targetPath: string }> {
		const projectDir = await this.ensureProjectDir(projectSlug);
		const projectRealRoot = await fs.realpath(projectDir);

		const cleaned = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
		if (cleaned.includes('\0')) {
			throw new PathEscapeError('Null byte in path');
		}

		const candidate = path.resolve(projectRealRoot, cleaned);
		this.assertWithinRoot(projectRealRoot, candidate);

		// Walk up to the nearest existing ancestor and verify realpath to defeat symlink escapes
		let probe = candidate;
		while (true) {
			try {
				const realProbe = await fs.realpath(probe);
				this.assertWithinRoot(projectRealRoot, realProbe);
				break;
			} catch (err) {
				const code = (err as NodeJS.ErrnoException).code;
				if (code !== 'ENOENT') throw err;
				const parent = path.dirname(probe);
				if (parent === probe) break;
				probe = parent;
			}
		}

		// Also check if candidate itself is a symlink pointing outside root
		try {
			const stat = await fs.lstat(candidate);
			if (stat.isSymbolicLink()) {
				const resolvedTarget = await fs.realpath(candidate);
				this.assertWithinRoot(projectRealRoot, resolvedTarget);
			}
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
		}

		return { projectRealRoot, targetPath: candidate };
	}

	async list(projectSlug: string, relativePath = '', includeHidden = true): Promise<{ path: string; entries: FileEntry[] }> {
		const { projectRealRoot, targetPath } = await this.resolveProjectPath(projectSlug, relativePath);
		const dirEntries = await fs.readdir(targetPath, { withFileTypes: true });
		const entries: FileEntry[] = [];

		for (const entry of dirEntries) {
			if (!includeHidden && entry.name.startsWith('.')) continue;
			const fullPath = path.join(targetPath, entry.name);
			let stat;
			try {
				stat = await fs.stat(fullPath);
				const realFull = await fs.realpath(fullPath);
				this.assertWithinRoot(projectRealRoot, realFull);
			} catch {
				continue;
			}
			const rel = path.relative(projectRealRoot, fullPath).replace(/\\/g, '/');
			entries.push({
				name: entry.name,
				path: rel,
				type: stat.isDirectory() ? 'directory' : 'file',
				size: stat.isDirectory() ? 0 : stat.size,
				modifiedAt: stat.mtime.toISOString(),
			});
		}

		entries.sort((a, b) => {
			if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
			return a.name.localeCompare(b.name);
		});

		return {
			path: path.relative(projectRealRoot, targetPath).replace(/\\/g, '/'),
			entries,
		};
	}

	async read(projectSlug: string, relativePath: string): Promise<{ path: string; content: string; size: number; modifiedAt: string }> {
		const { projectRealRoot, targetPath } = await this.resolveProjectPath(projectSlug, relativePath);
		const stat = await fs.stat(targetPath);
		if (stat.isDirectory()) {
			throw new Error('Cannot read a directory as a file');
		}
		if (stat.size > MAX_EDITABLE_BYTES) {
			throw new Error(`File exceeds maximum editable size (${MAX_EDITABLE_BYTES} bytes)`);
		}
		const buffer = await fs.readFile(targetPath);
		const probeLen = Math.min(buffer.length, 8192);
		for (let i = 0; i < probeLen; i++) {
			if (buffer[i] === 0) {
				throw new Error('Binary file cannot be opened in the text editor');
			}
		}
		return {
			path: path.relative(projectRealRoot, targetPath).replace(/\\/g, '/'),
			content: buffer.toString('utf8'),
			size: stat.size,
			modifiedAt: stat.mtime.toISOString(),
		};
	}

	async write(projectSlug: string, relativePath: string, content: string): Promise<{ path: string; size: number; modifiedAt: string }> {
		if (Buffer.byteLength(content, 'utf8') > MAX_EDITABLE_BYTES) {
			throw new Error(`Content exceeds maximum editable size (${MAX_EDITABLE_BYTES} bytes)`);
		}
		const { projectRealRoot, targetPath } = await this.resolveProjectPath(projectSlug, relativePath);
		const parentDir = path.dirname(targetPath);
		await fs.mkdir(parentDir, { recursive: true });
		const tempPath = path.join(parentDir, `.xernerx-tmp-${crypto.randomBytes(6).toString('hex')}`);
		await fs.writeFile(tempPath, content, 'utf8');
		await fs.rename(tempPath, targetPath);
		const stat = await fs.stat(targetPath);
		return {
			path: path.relative(projectRealRoot, targetPath).replace(/\\/g, '/'),
			size: stat.size,
			modifiedAt: stat.mtime.toISOString(),
		};
	}

	async create(projectSlug: string, relativePath: string, kind: 'file' | 'directory', content = ''): Promise<{ path: string; kind: 'file' | 'directory' }> {
		const { projectRealRoot, targetPath } = await this.resolveProjectPath(projectSlug, relativePath);
		if (kind === 'directory') {
			await fs.mkdir(targetPath, { recursive: true });
		} else {
			await fs.mkdir(path.dirname(targetPath), { recursive: true });
			await fs.writeFile(targetPath, content, { encoding: 'utf8', flag: 'wx' });
		}
		return {
			path: path.relative(projectRealRoot, targetPath).replace(/\\/g, '/'),
			kind,
		};
	}

	async rename(projectSlug: string, fromPath: string, toPath: string): Promise<{ fromPath: string; toPath: string }> {
		const from = await this.resolveProjectPath(projectSlug, fromPath);
		const to = await this.resolveProjectPath(projectSlug, toPath);
		if (from.targetPath === from.projectRealRoot || to.targetPath === to.projectRealRoot) {
			throw new PathEscapeError('Cannot rename the project root directory');
		}
		await fs.mkdir(path.dirname(to.targetPath), { recursive: true });
		await fs.rename(from.targetPath, to.targetPath);
		return {
			fromPath: path.relative(from.projectRealRoot, from.targetPath).replace(/\\/g, '/'),
			toPath: path.relative(to.projectRealRoot, to.targetPath).replace(/\\/g, '/'),
		};
	}

	async remove(projectSlug: string, relativePath: string): Promise<{ deleted: string }> {
		const { projectRealRoot, targetPath } = await this.resolveProjectPath(projectSlug, relativePath);
		if (targetPath === projectRealRoot) {
			throw new PathEscapeError('Cannot delete the project root directory');
		}
		await fs.rm(targetPath, { recursive: true, force: false });
		return {
			deleted: path.relative(projectRealRoot, targetPath).replace(/\\/g, '/'),
		};
	}

	async search(projectSlug: string, query: string, maxResults = 50): Promise<{ matches: Array<{ path: string; line: number; preview: string }> }> {
		const { projectRealRoot } = await this.resolveProjectPath(projectSlug, '');
		const needle = query.toLowerCase();
		const matches: Array<{ path: string; line: number; preview: string }> = [];

		const walk = async (dir: string): Promise<void> => {
			if (matches.length >= maxResults) return;
			const entries = await fs.readdir(dir, { withFileTypes: true });
			for (const entry of entries) {
				if (matches.length >= maxResults) return;
				if (entry.isDirectory()) {
					if (DEFAULT_IGNORED_SEARCH_DIRS.has(entry.name)) continue;
					await walk(path.join(dir, entry.name));
				} else if (entry.isFile()) {
					const fullPath = path.join(dir, entry.name);
					try {
						const stat = await fs.stat(fullPath);
						if (stat.size > 512 * 1024) continue;
						const buf = await fs.readFile(fullPath);
						if (buf.includes(0)) continue;
						const text = buf.toString('utf8');
						const lines = text.split(/\r?\n/);
						const rel = path.relative(projectRealRoot, fullPath).replace(/\\/g, '/');
						for (let i = 0; i < lines.length; i++) {
							if (lines[i].toLowerCase().includes(needle)) {
								matches.push({
									path: rel,
									line: i + 1,
									preview: lines[i].trim().slice(0, 200),
								});
								if (matches.length >= maxResults) return;
							}
						}
					} catch {
						// Ignore unreadable files
					}
				}
			}
		};

		await walk(projectRealRoot);
		return { matches };
	}

	private assertValidSlug(slug: string): void {
		if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(slug)) {
			throw new PathEscapeError('Invalid project slug');
		}
	}

	private assertWithinRoot(root: string, target: string): void {
		const normalizedRoot = path.resolve(root);
		const normalizedTarget = path.resolve(target);
		const rel = path.relative(normalizedRoot, normalizedTarget);
		if (rel.startsWith('..') || path.isAbsolute(rel)) {
			throw new PathEscapeError(`Target path escapes root: ${rel}`);
		}
	}
}
