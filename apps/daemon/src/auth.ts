/** @format */

import type { IncomingMessage } from 'node:http';
import { signDaemonTicket, timingSafeEqualStrings, verifyBearerSecret, verifyDaemonTicket, type DaemonTicketPayload, type DaemonTicketVerifyResult } from '@xernerx-hosting/protocol';
import type { DaemonConfig } from './config.js';

export { signDaemonTicket, timingSafeEqualStrings, verifyBearerSecret, verifyDaemonTicket, type DaemonTicketPayload, type DaemonTicketVerifyResult };

export type WsAuthResult =
	| {
			ok: true;
			mode: 'bearer' | 'ticket';
			userId?: string;
	  }
	| {
			ok: false;
			error: string;
	  };

export function verifyHttpBearerAuth(req: IncomingMessage, config: DaemonConfig): boolean {
	const header = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
	return verifyBearerSecret(header, config.nodeSecret);
}

export function verifyWsUpgradeAuth(req: IncomingMessage, config: DaemonConfig, nowMs = Date.now()): WsAuthResult {
	if (!config.nodeSecret) {
		return { ok: false, error: 'Daemon secret is not configured' };
	}

	const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
	if (authHeader && verifyBearerSecret(authHeader, config.nodeSecret)) {
		return { ok: true, mode: 'bearer' };
	}

	let ticket = '';
	try {
		const url = new URL(req.url || '/', 'http://localhost');
		ticket = url.searchParams.get('ticket') || '';
	} catch {
		return { ok: false, error: 'Invalid request URL' };
	}

	if (!ticket) {
		return { ok: false, error: 'Missing ticket or Bearer authorization' };
	}

	const verified = verifyDaemonTicket(ticket, config.nodeId, config.nodeSecret, nowMs);
	if (!verified.ok) {
		return { ok: false, error: verified.error };
	}

	return {
		ok: true,
		mode: 'ticket',
		userId: verified.payload.userId,
	};
}
