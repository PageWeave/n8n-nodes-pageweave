import { createHmac, timingSafeEqual } from 'node:crypto';

export const TIMESTAMP_TOLERANCE_SECONDS = 300;

const SECRET_PREFIX = 'whsec_';
const SIGNATURE_VERSION = 'v1';

export type SignatureFailure =
	| 'missing_body'
	| 'missing_headers'
	| 'invalid_timestamp'
	| 'stale_timestamp'
	| 'invalid_secret'
	| 'no_matching_signature';

export type SignatureResult =
	| { valid: true; id: string; timestamp: number }
	| { valid: false; reason: SignatureFailure };

function normalizeHeaders(headers: Record<string, unknown>): Record<string, string> {
	const normalized: Record<string, string> = {};
	for (const [name, value] of Object.entries(headers)) {
		if (typeof value === 'string') {
			normalized[name.toLowerCase()] = value;
		} else if (Array.isArray(value)) {
			normalized[name.toLowerCase()] = value.map(String).join(' ');
		}
	}
	return normalized;
}

function signingKey(secret: string): Buffer | undefined {
	// Endpoints created before Standard Webhooks store a bare hex secret, which
	// PageWeave still decodes as base64, so the prefix is optional here too.
	const encoded = secret.startsWith(SECRET_PREFIX) ? secret.slice(SECRET_PREFIX.length) : secret;
	const key = Buffer.from(encoded, 'base64');
	return key.length > 0 ? key : undefined;
}

export function isUsableSecret(secret: string | undefined): boolean {
	return typeof secret === 'string' && signingKey(secret) !== undefined;
}

export function computeSignature(
	secret: string,
	id: string,
	timestamp: string | number,
	body: Buffer | string,
): string {
	const key = signingKey(secret);
	if (!key) throw new Error('Signing secret is empty');

	return createHmac('sha256', key)
		.update(`${id}.${timestamp}.`)
		.update(body)
		.digest('base64');
}

/**
 * Verifies a Standard Webhooks delivery. The header is a space-delimited list
 * of `v1,<base64>` signatures, so any matching v1 entry is accepted.
 */
export function verifySignature(
	rawBody: Buffer | undefined,
	headers: Record<string, unknown>,
	secret: string | undefined,
	nowSeconds: number = Math.floor(Date.now() / 1000),
): SignatureResult {
	if (!rawBody) return { valid: false, reason: 'missing_body' };
	if (typeof secret !== 'string' || !secret) return { valid: false, reason: 'invalid_secret' };

	const normalized = normalizeHeaders(headers);
	const id = normalized['webhook-id'];
	const timestampHeader = normalized['webhook-timestamp'];
	const signatureHeader = normalized['webhook-signature'];

	if (!id || !timestampHeader || !signatureHeader) {
		return { valid: false, reason: 'missing_headers' };
	}

	if (!/^\d+$/.test(timestampHeader)) return { valid: false, reason: 'invalid_timestamp' };

	const timestamp = Number(timestampHeader);
	if (!Number.isSafeInteger(timestamp)) return { valid: false, reason: 'invalid_timestamp' };
	if (Math.abs(nowSeconds - timestamp) > TIMESTAMP_TOLERANCE_SECONDS) {
		return { valid: false, reason: 'stale_timestamp' };
	}

	const key = signingKey(secret);
	if (!key) return { valid: false, reason: 'invalid_secret' };

	const expected = createHmac('sha256', key)
		.update(`${id}.${timestampHeader}.`)
		.update(rawBody)
		.digest();

	for (const entry of signatureHeader.split(/\s+/).filter(Boolean)) {
		const comma = entry.indexOf(',');
		if (comma === -1) continue;
		if (entry.slice(0, comma) !== SIGNATURE_VERSION) continue;

		const received = Buffer.from(entry.slice(comma + 1), 'base64');
		if (received.length !== expected.length) continue;
		if (timingSafeEqual(received, expected)) {
			return { valid: true, id, timestamp };
		}
	}

	return { valid: false, reason: 'no_matching_signature' };
}
