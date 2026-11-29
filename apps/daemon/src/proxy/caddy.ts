/** @format */

import type { DomainRouteSpec, ProxySyncParams } from '@xernerx-hosting/protocol';

export interface CaddyJsonConfig {
	admin: { listen: string };
	apps: {
		http: {
			servers: {
				xernerx_https: {
					listen: string[];
					routes: Array<Record<string, unknown>>;
				};
			};
		};
		tls?: {
			automation: {
				policies: Array<Record<string, unknown>>;
			};
		};
	};
}

export function buildCaddyRoute(route: DomainRouteSpec): Record<string, unknown> {
	const match: Record<string, unknown> = {
		host: [route.hostname],
	};

	const normalizedPrefix = route.pathPrefix && route.pathPrefix !== '/' ? route.pathPrefix : null;
	if (normalizedPrefix) {
		match.path = [normalizedPrefix.endsWith('*') ? normalizedPrefix : `${normalizedPrefix.replace(/\/+$/, '')}*`];
	}

	return {
		'@id': `route_${route.id}`,
		match: [match],
		handle: [
			{
				handler: 'reverse_proxy',
				flush_interval: -1,
				upstreams: [
					{
						dial: `${route.upstreamHost}:${route.upstreamPort}`,
					},
				],
			},
		],
		terminal: true,
	};
}

export function buildCaddyConfig(params: ProxySyncParams): CaddyJsonConfig {
	// Sort longer path prefixes first so specific paths match before '/'
	const sortedRoutes = [...params.routes].sort((a, b) => (b.pathPrefix?.length || 0) - (a.pathPrefix?.length || 0));
	const routes = sortedRoutes.map(buildCaddyRoute);

	const config: CaddyJsonConfig = {
		admin: { listen: '0.0.0.0:2019' },
		apps: {
			http: {
				servers: {
					xernerx_https: {
						listen: [':80', ':443'],
						routes,
					},
				},
			},
		},
	};

	const dnsSubjects = new Set<string>(params.cloudflareSubjects);
	for (const route of params.routes) {
		if (route.tlsMode === 'cloudflare-dns01') {
			dnsSubjects.add(route.hostname);
		}
	}

	if (params.cloudflareApiToken && dnsSubjects.size > 0) {
		config.apps.tls = {
			automation: {
				policies: [
					{
						subjects: Array.from(dnsSubjects),
						issuers: [
							{
								module: 'acme',
								challenges: {
									dns: {
										provider: {
											name: 'cloudflare',
											api_token: params.cloudflareApiToken,
										},
									},
								},
							},
						],
					},
				],
			},
		};
	}

	return config;
}

export class CaddyProxyManager {
	constructor(private readonly adminUrl: string) {}

	async isAvailable(): Promise<boolean> {
		try {
			const res = await fetch(`${this.adminUrl}/config/`, { signal: AbortSignal.timeout(1500) });
			return res.ok;
		} catch {
			return false;
		}
	}

	async syncRoutes(params: ProxySyncParams): Promise<{ applied: boolean; routeCount: number; warning?: string }> {
		const config = buildCaddyConfig(params);
		try {
			const res = await fetch(`${this.adminUrl}/load`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(config),
				signal: AbortSignal.timeout(10000),
			});
			if (!res.ok) {
				const errText = await res.text();
				throw new Error(`Caddy returned ${res.status}: ${errText}`);
			}
			return { applied: true, routeCount: params.routes.length };
		} catch (err) {
			return {
				applied: false,
				routeCount: params.routes.length,
				warning: err instanceof Error ? err.message : String(err),
			};
		}
	}
}
