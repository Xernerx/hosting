/** @format */

import crypto from 'node:crypto';
import { daemonTicketPayloadSchema, type DaemonTicketPayload } from './schemas.js';

export type DaemonTicketVerifyResult =
	| {
			ok: true;
			payload: DaemonTicketPayload;
			expMs: number;
	  }
	| {
			ok: false;
			error: string;
	  };

export function timingSafeEqualStrings(candidate: string, expected: string): boolean {
	if (!candidate || !expected) return false;
	const candidateDigest = crypto.createHash('sha256').update(candidate, 'utf8').digest();
	const expectedDigest = crypto.createHash('sha256').update(expected, 'utf8').digest();
	return crypto.timingSafeEqual(candidateDigest, expectedDigest);
}

export function verifyBearerSecret(authorizationHeader: string | undefined, expectedSecret: string): boolean {
	if (!authorizationHeader || !expectedSecret) return false;
	const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
	if (!match || !match[1]) return false;
	return timingSafeEqualStrings(match[1].trim(), expectedSecret);
}

export function signDaemonTicket(payload: DaemonTicketPayload, nodeSecret: string): string {
	if (!nodeSecret) {
		throw new Error('nodeSecret is required to sign a daemon ticket');
	}
	const validated = daemonTicketPayloadSchema.parse(payload);
	const payloadB64Url = Buffer.from(JSON.stringify(validated), 'utf8').toString('base64url');
	const sigB64Url = crypto.createHmac('sha256', nodeSecret).update(payloadB64Url).digest('base64url');
	return `${payloadB64Url}.${sigB64Url}`;
}

export function verifyDaemonTicket(ticket: string, expectedNodeId: string, nodeSecret: string, nowMs = Date.now()): DaemonTicketVerifyResult {
	if (!nodeSecret) {
		return { ok: false, error: 'Daemon secret is not configured' };
	}
	if (!ticket || typeof ticket !== 'string') {
		return { ok: false, error: 'Missing ticket' };
	}

	const parts = ticket.split('.');
	if (parts.length !== 2 || !parts[0] || !parts[1]) {
		return { ok: false, error: 'Malformed ticket format' };
	}

	const [payloadB64Url, sigB64Url] = parts;
	if (!/^[A-Za-z0-9_-]+$/.test(payloadB64Url) || !/^[A-Za-z0-9_-]+$/.test(sigB64Url)) {
		return { ok: false, error: 'Invalid base64url ticket encoding' };
	}

	const expectedSig = crypto.createHmac('sha256', nodeSecret).update(payloadB64Url).digest('base64url');
	const sigBuf = Buffer.from(sigB64Url, 'utf8');
	const expectedBuf = Buffer.from(expectedSig, 'utf8');
	if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
		return { ok: false, error: 'Invalid ticket signature' };
	}

	let parsedJson: unknown;
	try {
		parsedJson = JSON.parse(Buffer.from(payloadB64Url, 'base64url').toString('utf8'));
	} catch {
		return { ok: false, error: 'Invalid ticket JSON payload' };
	}

	const parsedPayload = daemonTicketPayloadSchema.safeParse(parsedJson);
	if (!parsedPayload.success) {
		return { ok: false, error: 'Invalid ticket payload fields' };
	}

	const payload = parsedPayload.data;
	const expMs = payload.exp < 1e12 ? payload.exp * 1000 : payload.exp;
	if (!Number.isFinite(expMs) || expMs < nowMs) {
		return { ok: false, error: 'Ticket expired' };
	}

	if (payload.nodeId !== expectedNodeId) {
		return { ok: false, error: 'Ticket nodeId mismatch' };
	}

	return { ok: true, payload, expMs };
}
