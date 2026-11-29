/** @format */

import fs from 'node:fs/promises';
import os from 'node:os';
import type { HostMetricsSnapshot } from '@xernerx-hosting/protocol';

interface CpuSample {
	idle: number;
	total: number;
}

interface NetSample {
	rx: number;
	tx: number;
	timestamp: number;
}

export class MetricsCollector {
	private prevCpu: CpuSample | null = null;
	private prevNet: NetSample | null = null;

	constructor(
		private readonly hostProcPath: string,
		private readonly projectsRoot: string,
		private readonly getContainerCounts: () => Promise<{ running: number; total: number }>
	) {}

	async collect(): Promise<HostMetricsSnapshot> {
		const [cpuPercent, mem, disk, net, containers, loadAvg, uptimeSeconds] = await Promise.all([
			this.readCpuPercent(),
			this.readMemory(),
			this.readDisk(),
			this.readNetwork(),
			this.getContainerCounts().catch(() => ({ running: 0, total: 0 })),
			this.readLoadAvg(),
			this.readUptime(),
		]);

		return {
			cpuPercent: Number(cpuPercent.toFixed(1)),
			loadAvg,
			memoryUsedBytes: mem.used,
			memoryTotalBytes: mem.total,
			diskUsedBytes: disk.used,
			diskTotalBytes: disk.total,
			netRxBytesPerSec: Math.max(0, Math.round(net.rxPerSec)),
			netTxBytesPerSec: Math.max(0, Math.round(net.txPerSec)),
			containersRunning: containers.running,
			containersTotal: containers.total,
			uptimeSeconds: Math.round(uptimeSeconds),
		};
	}

	private async readCpuPercent(): Promise<number> {
		let sample: CpuSample | null = null;
		if (process.platform === 'linux') {
			try {
				const stat = await fs.readFile(`${this.hostProcPath}/stat`, 'utf8');
				const firstLine = stat.split('\n')[0];
				const parts = firstLine.trim().split(/\s+/).slice(1).map(Number);
				if (parts.length >= 4) {
					const idle = (parts[3] || 0) + (parts[4] || 0);
					const total = parts.reduce((sum, n) => sum + (Number.isFinite(n) ? n : 0), 0);
					sample = { idle, total };
				}
			} catch {
				// fallback below
			}
		}

		if (!sample) {
			const cpus = os.cpus();
			let idle = 0;
			let total = 0;
			for (const cpu of cpus) {
				idle += cpu.times.idle;
				total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.irq + cpu.times.idle;
			}
			sample = { idle, total };
		}

		if (!this.prevCpu) {
			this.prevCpu = sample;
			return 0;
		}
		const deltaIdle = sample.idle - this.prevCpu.idle;
		const deltaTotal = sample.total - this.prevCpu.total;
		this.prevCpu = sample;
		if (deltaTotal <= 0) return 0;
		return Math.min(100, Math.max(0, ((deltaTotal - deltaIdle) / deltaTotal) * 100));
	}

	private async readMemory(): Promise<{ used: number; total: number }> {
		if (process.platform === 'linux') {
			try {
				const meminfo = await fs.readFile(`${this.hostProcPath}/meminfo`, 'utf8');
				const map = new Map<string, number>();
				for (const line of meminfo.split('\n')) {
					const match = /^([^:]+):\s+(\d+)\s+kB/.exec(line);
					if (match) map.set(match[1], Number(match[2]) * 1024);
				}
				const total = map.get('MemTotal') || os.totalmem();
				const available = map.get('MemAvailable') ?? map.get('MemFree') ?? os.freemem();
				return { total, used: Math.max(0, total - available) };
			} catch {
				// fallback below
			}
		}
		const total = os.totalmem();
		const used = Math.max(0, total - os.freemem());
		return { used, total };
	}

	private async readDisk(): Promise<{ used: number; total: number }> {
		try {
			await fs.mkdir(this.projectsRoot, { recursive: true }).catch(() => {});
			const statfs = await fs.statfs(this.projectsRoot);
			const total = Number(statfs.blocks) * Number(statfs.bsize);
			const free = Number(statfs.bavail) * Number(statfs.bsize);
			return { total, used: Math.max(0, total - free) };
		} catch {
			return { used: 0, total: 0 };
		}
	}

	private async readNetwork(): Promise<{ rxPerSec: number; txPerSec: number }> {
		if (process.platform !== 'linux') {
			return { rxPerSec: 0, txPerSec: 0 };
		}
		try {
			const raw = await fs.readFile(`${this.hostProcPath}/net/dev`, 'utf8');
			let rx = 0;
			let tx = 0;
			for (const line of raw.split('\n').slice(2)) {
				const trimmed = line.trim();
				if (!trimmed || trimmed.startsWith('lo:') || trimmed.startsWith('docker') || trimmed.startsWith('br-') || trimmed.startsWith('veth')) continue;
				const [, values] = trimmed.split(':');
				if (!values) continue;
				const cols = values.trim().split(/\s+/).map(Number);
				rx += cols[0] || 0;
				tx += cols[8] || 0;
			}
			const now = Date.now();
			if (!this.prevNet) {
				this.prevNet = { rx, tx, timestamp: now };
				return { rxPerSec: 0, txPerSec: 0 };
			}
			const elapsedSec = Math.max(0.1, (now - this.prevNet.timestamp) / 1000);
			const rxPerSec = Math.max(0, (rx - this.prevNet.rx) / elapsedSec);
			const txPerSec = Math.max(0, (tx - this.prevNet.tx) / elapsedSec);
			this.prevNet = { rx, tx, timestamp: now };
			return { rxPerSec, txPerSec };
		} catch {
			return { rxPerSec: 0, txPerSec: 0 };
		}
	}

	private async readLoadAvg(): Promise<[number, number, number]> {
		if (process.platform === 'linux') {
			try {
				const raw = await fs.readFile(`${this.hostProcPath}/loadavg`, 'utf8');
				const [a, b, c] = raw.trim().split(/\s+/).map(Number);
				return [a || 0, b || 0, c || 0];
			} catch {
				// fallback below
			}
		}
		const [a, b, c] = os.loadavg();
		return [Number((a || 0).toFixed(2)), Number((b || 0).toFixed(2)), Number((c || 0).toFixed(2))];
	}

	private async readUptime(): Promise<number> {
		if (process.platform === 'linux') {
			try {
				const raw = await fs.readFile(`${this.hostProcPath}/uptime`, 'utf8');
				return Number(raw.trim().split(/\s+/)[0]) || os.uptime();
			} catch {
				// fallback below
			}
		}
		return os.uptime();
	}
}
