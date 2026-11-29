/** @format */

import { XernerxDaemonServer } from './agent.js';
import { loadDaemonConfig } from './config.js';

export { XernerxDaemonServer, XernerxDaemon } from './agent.js';
export { loadDaemonConfig, type DaemonConfig } from './config.js';
export {
	signDaemonTicket,
	timingSafeEqualStrings,
	verifyBearerSecret,
	verifyDaemonTicket,
	verifyHttpBearerAuth,
	verifyWsUpgradeAuth,
	type DaemonTicketPayload,
	type DaemonTicketVerifyResult,
	type WsAuthResult,
} from './auth.js';
export { ProjectFsService, PathEscapeError } from './files/fs-service.js';
export { buildCaddyConfig, buildCaddyRoute, CaddyProxyManager } from './proxy/caddy.js';
export { mergeAuthorizedKeys, syncAuthorizedKeysFile, sanitizePublicKey } from './ssh/keys-sync.js';

const isDirectEntry = Boolean(process.argv[1] && (process.argv[1].endsWith('index.ts') || process.argv[1].endsWith('index.js')));

if (isDirectEntry) {
	const config = loadDaemonConfig();
	if (!config.nodeSecret) {
		console.error('[daemon] Missing NODE_SECRET environment variable.');
		process.exit(1);
	}

	const daemon = new XernerxDaemonServer(config);
	daemon
		.start()
		.then(({ host, port }) => {
			console.log(`[daemon] Xernerx Node Daemon v${config.version} (node=${config.nodeId}) listening on http://${host}:${port}`);
		})
		.catch((err) => {
			console.error('[daemon] Failed to start listener:', err);
			process.exit(1);
		});

	const shutdown = () => {
		console.log('[daemon] Shutting down...');
		void daemon.stop().finally(() => {
			process.exit(0);
		});
	};
	process.on('SIGINT', shutdown);
	process.on('SIGTERM', shutdown);
}
