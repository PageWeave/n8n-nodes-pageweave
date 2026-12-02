import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
	computeSignature,
	TIMESTAMP_TOLERANCE_SECONDS,
	verifySignature,
} from '../nodes/PageWeaveTrigger/signature';

const SIGNING_VECTOR = 'whsec_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=';
const ID = 'msg_01JTESTDELIVERY0000000000';
const TIMESTAMP = '1796205600';
const NOW = Number(TIMESTAMP);
const BODY = Buffer.from(
	'{"id":"msg_01JTESTDELIVERY0000000000","type":"form.submission.created","timestamp":"2026-12-02T10:00:00Z","data":{"submission_id":"sub-1","test":true}}',
);
const SIGNATURE = 'ojolGyG6A4bW464d0mvOOvnRoq1A+hO+nkM+PxZxWO4=';

function signedHeaders(signature = `v1,${SIGNATURE}`): Record<string, string> {
	return {
		'webhook-id': ID,
		'webhook-timestamp': TIMESTAMP,
		'webhook-signature': signature,
	};
}

describe('computeSignature', () => {
	it('matches the fixed known-answer vector', () => {
		expect(computeSignature(SIGNING_VECTOR, ID, TIMESTAMP, BODY)).toBe(SIGNATURE);
	});

	it('decodes a legacy hex secret the same way PageWeave does', () => {
		const legacy = 'a'.repeat(64);
		const expected = createHmac('sha256', Buffer.from(legacy, 'base64'))
			.update(`${ID}.${TIMESTAMP}.`)
			.update(BODY)
			.digest('base64');

		expect(computeSignature(legacy, ID, TIMESTAMP, BODY)).toBe(expected);
	});

	it('throws on an empty secret', () => {
		expect(() => computeSignature('', ID, TIMESTAMP, BODY)).toThrow('Signing secret is empty');
	});
});

describe('verifySignature', () => {
	it('accepts a valid v1 signature', () => {
		expect(verifySignature(BODY, signedHeaders(), SIGNING_VECTOR, NOW)).toEqual({
			valid: true,
			id: ID,
			timestamp: NOW,
		});
	});

	it('accepts prefixed and unprefixed forms of the same key', () => {
		expect(verifySignature(BODY, signedHeaders(), SIGNING_VECTOR.slice('whsec_'.length), NOW).valid).toBe(
			true,
		);
		const unprefixed = computeSignature(SIGNING_VECTOR.slice('whsec_'.length), ID, TIMESTAMP, BODY);
		expect(verifySignature(BODY, signedHeaders(`v1,${unprefixed}`), SIGNING_VECTOR, NOW).valid).toBe(true);
	});

	it('normalizes header casing', () => {
		const headers = {
			'Webhook-Id': ID,
			'Webhook-Timestamp': TIMESTAMP,
			'Webhook-Signature': `v1,${SIGNATURE}`,
		};
		expect(verifySignature(BODY, headers, SIGNING_VECTOR, NOW).valid).toBe(true);
	});

	it('accepts a legacy hex secret', () => {
		const legacy = '0123456789abcdef'.repeat(4);
		const signature = computeSignature(legacy, ID, TIMESTAMP, BODY);
		expect(verifySignature(BODY, signedHeaders(`v1,${signature}`), legacy, NOW).valid).toBe(true);
	});

	it('rejects a wrong secret', () => {
		const wrong = 'whsec_' + Buffer.alloc(32, 7).toString('base64');
		const signature = computeSignature(wrong, ID, TIMESTAMP, BODY);

		expect(verifySignature(BODY, signedHeaders(`v1,${signature}`), SIGNING_VECTOR, NOW)).toEqual({
			valid: false,
			reason: 'no_matching_signature',
		});
	});

	it('rejects a tampered body', () => {
		expect(
			verifySignature(Buffer.from(BODY.toString().replace('sub-1', 'sub-2')), signedHeaders(), SIGNING_VECTOR, NOW),
		).toEqual({ valid: false, reason: 'no_matching_signature' });
	});

	it('accepts any matching v1 entry in a space-delimited list', () => {
		const wrong = computeSignature('whsec_' + Buffer.alloc(32, 7).toString('base64'), ID, TIMESTAMP, BODY);
		const header = `v2a,AAAA v1,${wrong}  v1,${SIGNATURE}`;

		expect(verifySignature(BODY, signedHeaders(header), SIGNING_VECTOR, NOW).valid).toBe(true);
	});

	it('ignores non-v1 schemes', () => {
		expect(verifySignature(BODY, signedHeaders(`v2a,${SIGNATURE}`), SIGNING_VECTOR, NOW)).toEqual({
			valid: false,
			reason: 'no_matching_signature',
		});
	});

	it('rejects malformed signature entries', () => {
		for (const header of ['garbage', 'v1,', 'v1,!!!!']) {
			expect(verifySignature(BODY, signedHeaders(header), SIGNING_VECTOR, NOW)).toEqual({
				valid: false,
				reason: 'no_matching_signature',
			});
		}
	});

	it('rejects a missing body', () => {
		expect(verifySignature(undefined, signedHeaders(), SIGNING_VECTOR, NOW)).toEqual({
			valid: false,
			reason: 'missing_body',
		});
	});

	it('rejects missing headers', () => {
		const headers = signedHeaders();
		for (const name of ['webhook-id', 'webhook-timestamp', 'webhook-signature']) {
			const broken = { ...headers };
			delete broken[name];
			expect(verifySignature(BODY, broken, SIGNING_VECTOR, NOW)).toEqual({
				valid: false,
				reason: 'missing_headers',
			});
		}
		expect(verifySignature(BODY, {}, SIGNING_VECTOR, NOW)).toEqual({
			valid: false,
			reason: 'missing_headers',
		});
	});

	it('rejects malformed timestamps', () => {
		for (const timestamp of ['abc', '1796205600.5', '-1']) {
			expect(
				verifySignature(BODY, { ...signedHeaders(), 'webhook-timestamp': timestamp }, SIGNING_VECTOR, NOW),
			).toEqual({ valid: false, reason: 'invalid_timestamp' });
		}
	});

	it('rejects timestamps outside the tolerance in both directions', () => {
		expect(verifySignature(BODY, signedHeaders(), SIGNING_VECTOR, NOW + TIMESTAMP_TOLERANCE_SECONDS + 1)).toEqual({
			valid: false,
			reason: 'stale_timestamp',
		});
		expect(verifySignature(BODY, signedHeaders(), SIGNING_VECTOR, NOW - TIMESTAMP_TOLERANCE_SECONDS - 1)).toEqual({
			valid: false,
			reason: 'stale_timestamp',
		});
	});

	it('accepts timestamps on the tolerance boundary', () => {
		expect(verifySignature(BODY, signedHeaders(), SIGNING_VECTOR, NOW + TIMESTAMP_TOLERANCE_SECONDS).valid).toBe(
			true,
		);
		expect(verifySignature(BODY, signedHeaders(), SIGNING_VECTOR, NOW - TIMESTAMP_TOLERANCE_SECONDS).valid).toBe(
			true,
		);
	});

	it('rejects unusable secrets', () => {
		for (const secret of ['', 'whsec_']) {
			expect(verifySignature(BODY, signedHeaders(), secret, NOW)).toEqual({
				valid: false,
				reason: 'invalid_secret',
			});
		}
	});
});
