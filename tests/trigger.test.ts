import type { IDataObject, IHookFunctions, IWebhookFunctions } from 'n8n-workflow';
import { describe, expect, it, vi } from 'vitest';

import { PageWeaveTrigger } from '../nodes/PageWeaveTrigger/PageWeaveTrigger.node';
import { computeSignature } from '../nodes/PageWeaveTrigger/signature';
import { createContext, testNode } from './helpers';

const WEBHOOK_URL = 'https://n8n.example.com/webhook/pageweave';
const TEST_WEBHOOK_URL = 'https://n8n.example.com/webhook-test/pageweave';

function createHookContext(
	params: Record<string, unknown>,
	responses: Parameters<typeof createContext>[0],
	state: IDataObject = {},
) {
	const base = createContext(responses);
	const context = {
		...base.context,
		getMode: () => params.mode ?? 'internal',
		getWorkflowStaticData: () => state,
		getNodeWebhookUrl: () => params.webhookUrl ?? WEBHOOK_URL,
		getNodeParameter: (name: string, fallback?: unknown) =>
			name in params ? params[name] : fallback,
		getWorkflow: () => ({ id: 'workflow-1' }),
	};

	return {
		context: context as unknown as IHookFunctions,
		requests: base.requests,
		state,
	};
}

function createWebhookContext(options: {
	rawBody?: Buffer;
	lazyRawBody?: Buffer;
	body: IDataObject;
	headers: Record<string, string>;
	mode?: string;
	state?: IDataObject;
}) {
	const response = {
		statusCode: 200,
		body: '' as string,
		status(code: number) {
			this.statusCode = code;
			return this;
		},
		send(body: string) {
			this.body = body;
			return this;
		},
		end() {
			return this;
		},
	};

	const warn = vi.fn();
	const request = {
		rawBody: options.rawBody,
		readRawBody: async () => {
			request.rawBody = options.lazyRawBody;
		},
	};

	const context = {
		getMode: () => options.mode ?? 'webhook',
		getWorkflowStaticData: () => options.state ?? {},
		getRequestObject: () => request,
		getHeaderData: () => options.headers,
		getBodyData: () => options.body,
		getResponseObject: () => response,
		getNode: () => testNode,
		getCredentials: () => ({ baseUrl: 'https://pageweave.dev', apiKey: 'pw_test' }),
		helpers: {
			returnJsonArray: (items: IDataObject[]) => items.map((json) => ({ json })),
		},
		logger: { warn },
	};

	return {
		context: context as unknown as IWebhookFunctions,
		response,
		warn,
	};
}

function signedHeaders(
	id: string,
	rawBody: Buffer,
	secret: string,
	timestamp = Math.floor(Date.now() / 1000),
): Record<string, string> {
	return {
		'webhook-id': id,
		'webhook-timestamp': String(timestamp),
		'webhook-signature': `v1,${computeSignature(secret, id, String(timestamp), rawBody)}`,
	};
}

describe('PageWeaveTrigger lifecycle', () => {
	it('creates, activates, and stores a webhook endpoint', async () => {
		const trigger = new PageWeaveTrigger();
		const { context, requests, state } = createHookContext(
			{
				websiteId: { mode: 'id', value: 'site-1' },
				events: ['form.submission.created'],
				formIds: 'form-1, form-2',
			},
			[
				{
					statusCode: 200,
					body: {
						data: [],
						pagination: { limit: 100, has_more: false, next_cursor: null },
					},
				},
				{ statusCode: 201, body: { id: 'wh-1', secret: 'secret-1' } },
				{ statusCode: 200, body: { id: 'wh-1', active: true } },
			],
		);

		await expect(
			trigger.webhookMethods.default.create.call(context),
		).resolves.toBe(true);

		expect(requests[1].method).toBe('POST');
		expect(requests[1].body).toBe(
			JSON.stringify({
				url: WEBHOOK_URL,
				events: ['form.submission.created'],
				form_ids: ['form-1', 'form-2'],
			}),
		);
		expect(requests[2].method).toBe('PATCH');
		expect(requests[2].body).toBe(
			JSON.stringify({
				events: ['form.submission.created'],
				form_ids: ['form-1', 'form-2'],
				active: true,
			}),
		);
		expect(state).toMatchObject({
			webhookId: 'wh-1',
			webhookSecret: 'secret-1',
			webhookUrl: WEBHOOK_URL,
		});
	});

	it('uses a fresh create idempotency key after the endpoint is deleted', async () => {
		const trigger = new PageWeaveTrigger();
		const { context, requests, state } = createHookContext(
			{
				websiteId: { mode: 'id', value: 'site-1' },
				events: ['form.submission.created'],
				formIds: '',
			},
			[
				{
					statusCode: 200,
					body: {
						data: [],
						pagination: { limit: 100, has_more: false, next_cursor: null },
					},
				},
				{ statusCode: 201, body: { id: 'wh-1', secret: 'secret-1' } },
				{ statusCode: 200, body: { id: 'wh-1', active: true } },
				{ statusCode: 204 },
				{
					statusCode: 200,
					body: {
						data: [],
						pagination: { limit: 100, has_more: false, next_cursor: null },
					},
				},
				{ statusCode: 201, body: { id: 'wh-2', secret: 'secret-2' } },
				{ statusCode: 200, body: { id: 'wh-2', active: true } },
			],
		);

		await trigger.webhookMethods.default.create.call(context);
		await trigger.webhookMethods.default.delete.call(context);
		await trigger.webhookMethods.default.create.call(context);

		const posts = requests.filter((request) => request.method === 'POST');
		expect(posts).toHaveLength(2);
		expect((posts[0].headers as Record<string, string>)['Idempotency-Key']).not.toBe(
			(posts[1].headers as Record<string, string>)['Idempotency-Key'],
		);
		expect(state).toMatchObject({ webhookId: 'wh-2', webhookSecret: 'secret-2' });
	});

	it('reuses the stored endpoint and rotates its secret', async () => {
		const trigger = new PageWeaveTrigger();
		const { context, requests } = createHookContext(
			{
				websiteId: { mode: 'id', value: 'site-1' },
				events: ['form.submission.created'],
				formIds: '',
			},
			[
				{ statusCode: 200, body: { webhook_id: 'wh-1', secret: 'rotated' } },
				{ statusCode: 200, body: { id: 'wh-1', active: true } },
			],
			{ webhookId: 'wh-1', webhookSecret: 'old', webhookUrl: WEBHOOK_URL },
		);

		await trigger.webhookMethods.default.create.call(context);

		expect(requests[0].url).toContain('/webhooks/wh-1/rotate_secret');
		expect(requests[1].body).toContain('"active":true');
	});

	it('reports an existing endpoint as present', async () => {
		const trigger = new PageWeaveTrigger();
		const { context, requests } = createHookContext(
			{
				websiteId: { mode: 'id', value: 'site-1' },
				events: ['form.submission.created'],
				formIds: '',
			},
			[
				{
					statusCode: 200,
					body: {
						id: 'wh-1',
						url: WEBHOOK_URL,
						active: true,
						auto_disabled: false,
						events: ['form.submission.created'],
						form_ids: [],
					},
				},
			],
			{ webhookId: 'wh-1', webhookSecret: 'secret-1', webhookUrl: WEBHOOK_URL },
		);

		await expect(
			trigger.webhookMethods.default.checkExists.call(context),
		).resolves.toBe(true);
		expect(requests).toHaveLength(1);
	});

	it('re-registers when the stored signing secret is unusable', async () => {
		const trigger = new PageWeaveTrigger();
		const { context, requests } = createHookContext(
			{
				websiteId: { mode: 'id', value: 'site-1' },
				events: ['form.submission.created'],
				formIds: '',
			},
			[],
			{ webhookId: 'wh-1', webhookSecret: 'whsec_', webhookUrl: WEBHOOK_URL },
		);

		await expect(
			trigger.webhookMethods.default.checkExists.call(context),
		).resolves.toBe(false);
		expect(requests).toHaveLength(0);
	});

	it('reactivates an auto-disabled endpoint', async () => {
		const trigger = new PageWeaveTrigger();
		const { context, requests } = createHookContext(
			{
				websiteId: { mode: 'id', value: 'site-1' },
				events: ['form.submission.created'],
				formIds: '',
			},
			[
				{
					statusCode: 200,
					body: {
						id: 'wh-1',
						url: WEBHOOK_URL,
						active: false,
						auto_disabled: true,
						events: ['form.submission.created'],
						form_ids: [],
					},
				},
				{ statusCode: 200, body: { id: 'wh-1', active: true } },
			],
			{ webhookId: 'wh-1', webhookSecret: 'secret-1', webhookUrl: WEBHOOK_URL },
		);

		await expect(
			trigger.webhookMethods.default.checkExists.call(context),
		).resolves.toBe(true);
		expect(requests[1].method).toBe('PATCH');
		expect(requests[1].body).toContain('"active":true');
	});

	it('forgets an endpoint that PageWeave no longer has', async () => {
		const trigger = new PageWeaveTrigger();
		const { context, state } = createHookContext(
			{
				websiteId: { mode: 'id', value: 'site-1' },
				events: ['form.submission.created'],
				formIds: '',
			},
			[{ statusCode: 404, body: { title: 'Not Found' } }],
			{ webhookId: 'gone', webhookSecret: 'secret-1', webhookUrl: WEBHOOK_URL },
		);

		await expect(
			trigger.webhookMethods.default.checkExists.call(context),
		).resolves.toBe(false);
		expect(state).not.toHaveProperty('webhookId');
	});

	it('deletes a test endpoint by URL when static data has no ID', async () => {
		const trigger = new PageWeaveTrigger();
		const { context, requests } = createHookContext(
			{ websiteId: { mode: 'id', value: 'site-1' }, webhookUrl: TEST_WEBHOOK_URL },
			[
				{
					statusCode: 200,
					body: {
						data: [{ id: 'wh-test', url: TEST_WEBHOOK_URL }],
						pagination: { limit: 100, has_more: false, next_cursor: null },
					},
				},
				{ statusCode: 204 },
			],
		);

		await expect(
			trigger.webhookMethods.default.delete.call(context),
		).resolves.toBe(true);
		expect(requests[1].method).toBe('DELETE');
		expect(requests[1].url).toContain('/webhooks/wh-test');
	});
	it('deletes the stored endpoint after the n8n URL changes', async () => {
		const trigger = new PageWeaveTrigger();
		const { context, requests, state } = createHookContext(
			{ websiteId: { mode: 'id', value: 'site-1' }, webhookUrl: WEBHOOK_URL },
			[{ statusCode: 204 }],
			{
				webhookId: 'wh-live',
				webhookSecret: 'secret-1',
				webhookUrl: 'https://old.example.com/webhook/pageweave',
			},
		);

		await expect(trigger.webhookMethods.default.delete.call(context)).resolves.toBe(true);

		expect(requests[0].method).toBe('DELETE');
		expect(requests[0].url).toContain('/webhooks/wh-live');
		expect(state).not.toHaveProperty('webhookId');
	});
});

describe('PageWeaveTrigger webhook', () => {
	const secret = 'whsec_' + Buffer.alloc(32, 1).toString('base64');
	const testSecret = 'whsec_' + Buffer.alloc(32, 2).toString('base64');
	const body: IDataObject = {
		id: 'msg-1',
		type: 'form.submission.created',
		timestamp: '2026-12-02T10:00:00Z',
		data: {
			submission_id: 'sub-1',
			form_id: 'form-1',
			form_name: 'Contact',
			fields: { email: 'a@example.com' },
			files: [],
			submitted_at: '2026-12-02T09:59:00Z',
			spam: { verdict: 'ham', score: 0, signals: {} },
		},
	};

	it('accepts a valid signature and emits the event', async () => {
		const trigger = new PageWeaveTrigger();
		const rawBody = Buffer.from(JSON.stringify(body));
		const { context } = createWebhookContext({
			rawBody,
			body,
			headers: signedHeaders('msg-1', rawBody, secret),
			state: { webhookSecret: secret },
		});

		const result = await trigger.webhook.call(context);

		expect(result.workflowData?.[0]?.[0]?.json).toEqual({
			id: 'msg-1',
			type: 'form.submission.created',
			event: 'form.submission.created',
			timestamp: '2026-12-02T10:00:00Z',
			data: body.data,
			test: false,
			delivery_id: 'msg-1',
		});
	});

	it('rejects a tampered body with 401', async () => {
		const trigger = new PageWeaveTrigger();
		const rawBody = Buffer.from(JSON.stringify(body));
		const { context, response, warn } = createWebhookContext({
			rawBody,
			body,
			headers: signedHeaders('msg-1', Buffer.from('tampered'), secret),
			state: { webhookSecret: secret },
		});

		const result = await trigger.webhook.call(context);

		expect(result.noWebhookResponse).toBe(true);
		expect(response.statusCode).toBe(401);
		expect(response.body).toBe('Invalid signature');
		expect(warn).toHaveBeenCalledOnce();
	});

	it('rejects a request with no signature headers', async () => {
		const trigger = new PageWeaveTrigger();
		const { context, response, warn } = createWebhookContext({
			rawBody: Buffer.from(JSON.stringify(body)),
			body,
			headers: {},
			state: { webhookSecret: secret },
		});

		const result = await trigger.webhook.call(context);
		expect(result.noWebhookResponse).toBe(true);
		expect(response.statusCode).toBe(401);
		expect(response.body).toBe('Missing signature headers');
		expect(warn.mock.calls[0][0]).toContain('removed legacy scheme');
	});

	it('rejects a stale timestamp', async () => {
		const trigger = new PageWeaveTrigger();
		const rawBody = Buffer.from(JSON.stringify(body));
		const staleTimestamp = Math.floor(Date.now() / 1000) - 600;
		const { context, response, warn } = createWebhookContext({
			rawBody,
			body,
			headers: signedHeaders('msg-1', rawBody, secret, staleTimestamp),
			state: { webhookSecret: secret },
		});

		const result = await trigger.webhook.call(context);
		expect(result.noWebhookResponse).toBe(true);
		expect(response.statusCode).toBe(401);
		expect(response.body).toBe('Stale timestamp');
		expect(warn.mock.calls[0][0]).toContain('timestamp tolerance');
	});

	it('marks test deliveries', async () => {
		const trigger = new PageWeaveTrigger();
		const testBody: IDataObject = {
			...body,
			data: { ...(body.data as IDataObject), test: true },
		};
		const rawBody = Buffer.from(JSON.stringify(testBody));
		const { context } = createWebhookContext({
			rawBody,
			body: testBody,
			headers: signedHeaders('msg-1', rawBody, testSecret),
			mode: 'manual',
			state: { testWebhookSecret: testSecret },
		});

		const result = await trigger.webhook.call(context);
		expect(result.workflowData?.[0]?.[0]?.json).toMatchObject({ test: true });
	});

	it('ignores a repeated webhook ID', async () => {
		const trigger = new PageWeaveTrigger();
		const rawBody = Buffer.from(JSON.stringify(body));
		const state: IDataObject = {
			webhookSecret: secret,
			recentDeliveryIds: ['msg-1'],
		};
		const { context } = createWebhookContext({
			rawBody,
			body,
			headers: signedHeaders('msg-1', rawBody, secret),
			state,
		});

		const result = await trigger.webhook.call(context);

		expect(result.workflowData).toBeUndefined();
		expect(result.webhookResponse).toBe('OK');
	});

	it('records a new webhook ID and acknowledges a repeat', async () => {
		const trigger = new PageWeaveTrigger();
		const rawBody = Buffer.from(JSON.stringify(body));
		const state: IDataObject = { webhookSecret: secret };
		const { context } = createWebhookContext({
			rawBody,
			body,
			headers: signedHeaders('msg-1', rawBody, secret),
			state,
		});

		await trigger.webhook.call(context);
		expect(state.recentDeliveryIds).toEqual(['msg-1']);

		const result = await trigger.webhook.call(context);
		expect(result.webhookResponse).toBe('OK');
		expect(state.recentDeliveryIds).toEqual(['msg-1']);
	});

	it('bounds the recent webhook ID list at 50', async () => {
		const trigger = new PageWeaveTrigger();
		const newBody: IDataObject = { ...body, id: 'msg-new' };
		const rawBody = Buffer.from(JSON.stringify(newBody));
		const state: IDataObject = {
			webhookSecret: secret,
			recentDeliveryIds: Array.from({ length: 50 }, (_, index) => `old-${index}`),
		};
		const { context } = createWebhookContext({
			rawBody,
			body: newBody,
			headers: signedHeaders('msg-new', rawBody, secret),
			state,
		});

		await trigger.webhook.call(context);

		const recent = state.recentDeliveryIds as string[];
		expect(recent).toHaveLength(50);
		expect(recent).toContain('msg-new');
		expect(recent).not.toContain('old-0');
	});

	it('reads the event name from the body, not the removed header', async () => {
		const trigger = new PageWeaveTrigger();
		const rawBody = Buffer.from(JSON.stringify(body));
		const { context } = createWebhookContext({
			rawBody,
			body,
			headers: {
				...signedHeaders('msg-1', rawBody, secret),
				'x-webhook-event': 'other.event',
			},
			state: { webhookSecret: secret },
		});

		const result = await trigger.webhook.call(context);

		expect(result.workflowData?.[0]?.[0]?.json).toMatchObject({
			type: 'form.submission.created',
			event: 'form.submission.created',
		});
	});

	it('rejects a payload without an event type', async () => {
		const trigger = new PageWeaveTrigger();
		const malformed: IDataObject = {
			id: 'msg-1',
			timestamp: '2026-12-02T10:00:00Z',
			data: {},
		};
		const rawBody = Buffer.from(JSON.stringify(malformed));
		const { context, response } = createWebhookContext({
			rawBody,
			body: malformed,
			headers: signedHeaders('msg-1', rawBody, secret),
			state: { webhookSecret: secret },
		});

		const result = await trigger.webhook.call(context);

		expect(result.noWebhookResponse).toBe(true);
		expect(response.statusCode).toBe(400);
		expect(response.body).toBe('Missing event type');
	});

	it('reads the raw body through n8n when it is not cached', async () => {
		const trigger = new PageWeaveTrigger();
		const rawBody = Buffer.from(JSON.stringify(body));
		const { context } = createWebhookContext({
			lazyRawBody: rawBody,
			body,
			headers: signedHeaders('msg-1', rawBody, secret),
			state: { webhookSecret: secret },
		});

		const result = await trigger.webhook.call(context);

		expect(result.workflowData?.[0]?.[0]?.json).toMatchObject({
			id: 'msg-1',
			type: 'form.submission.created',
		});
	});

	it('accepts a legacy hex secret', async () => {
		const trigger = new PageWeaveTrigger();
		const legacy = '0123456789abcdef'.repeat(4);
		const rawBody = Buffer.from(JSON.stringify(body));
		const { context } = createWebhookContext({
			rawBody,
			body,
			headers: signedHeaders('msg-1', rawBody, legacy),
			state: { webhookSecret: legacy },
		});

		const result = await trigger.webhook.call(context);

		expect(result.workflowData?.[0]?.[0]?.json).toMatchObject({
			id: 'msg-1',
			type: 'form.submission.created',
		});
	});
});

describe('PageWeaveTrigger recovery', () => {
	it('adopts an endpoint that already points at the n8n URL', async () => {
		const trigger = new PageWeaveTrigger();
		const { context, requests, state } = createHookContext(
			{
				websiteId: { mode: 'id', value: 'site-1' },
				events: ['form.submission.created'],
				formIds: '',
			},
			[
				{
					statusCode: 200,
					body: {
						data: [{ id: 'wh-adopt', url: WEBHOOK_URL }],
						pagination: { limit: 100, has_more: false, next_cursor: null },
					},
				},
				{ statusCode: 200, body: { webhook_id: 'wh-adopt', secret: 'adopted' } },
				{ statusCode: 200, body: { id: 'wh-adopt', active: true } },
			],
		);

		await expect(trigger.webhookMethods.default.create.call(context)).resolves.toBe(true);

		expect(requests[1].url).toContain('/webhooks/wh-adopt/rotate_secret');
		expect(requests[2].method).toBe('PATCH');
		expect(state).toMatchObject({
			webhookId: 'wh-adopt',
			webhookSecret: 'adopted',
			webhookUrl: WEBHOOK_URL,
		});
	});

	it('deletes a created endpoint when activation fails', async () => {
		const trigger = new PageWeaveTrigger();
		const { context, requests, state } = createHookContext(
			{
				websiteId: { mode: 'id', value: 'site-1' },
				events: ['form.submission.created'],
				formIds: '',
			},
			[
				{
					statusCode: 200,
					body: {
						data: [],
						pagination: { limit: 100, has_more: false, next_cursor: null },
					},
				},
				{ statusCode: 201, body: { id: 'wh-new', secret: 'secret-new' } },
				{
					statusCode: 422,
					body: { title: 'Validation Error', detail: 'URL is not publicly reachable' },
				},
				{ statusCode: 204 },
			],
		);

		await expect(trigger.webhookMethods.default.create.call(context)).rejects.toThrow(
			/Validation Error/,
		);

		expect(requests[3].method).toBe('DELETE');
		expect(requests[3].url).toContain('/webhooks/wh-new');
		expect(state).not.toHaveProperty('webhookId');
	});

	it('moves the endpoint to a new n8n URL in checkExists', async () => {
		const trigger = new PageWeaveTrigger();
		const { context, requests, state } = createHookContext(
			{
				websiteId: { mode: 'id', value: 'site-1' },
				events: ['form.submission.created'],
				formIds: '',
			},
			[
				{
					statusCode: 200,
					body: {
						id: 'wh-1',
						url: 'https://old.example.com/webhook/pageweave',
						active: true,
						auto_disabled: false,
						events: ['form.submission.created'],
						form_ids: [],
					},
				},
				{ statusCode: 200, body: { id: 'wh-1', active: true } },
			],
			{
				webhookId: 'wh-1',
				webhookSecret: 'secret-1',
				webhookUrl: 'https://old.example.com/webhook/pageweave',
			},
		);

		await expect(trigger.webhookMethods.default.checkExists.call(context)).resolves.toBe(true);

		expect(requests[1].method).toBe('PATCH');
		expect(requests[1].body).toContain(JSON.stringify(WEBHOOK_URL));
		expect(state.webhookUrl).toBe(WEBHOOK_URL);
	});
});

describe('PageWeaveTrigger cross-slot signature fallback', () => {
	it('accepts the test secret on a production delivery', async () => {
		const trigger = new PageWeaveTrigger();
		const secret = 'whsec_' + Buffer.alloc(32, 3).toString('base64');
		const body: IDataObject = {
			id: 'msg-1',
			type: 'form.submission.created',
			timestamp: '2026-12-02T10:00:00Z',
			data: { submission_id: 'sub-1' },
		};
		const rawBody = Buffer.from(JSON.stringify(body));
		const { context } = createWebhookContext({
			rawBody,
			body,
			headers: signedHeaders('msg-1', rawBody, secret),
			state: { testWebhookSecret: secret },
		});

		const result = await trigger.webhook.call(context);

		expect(result.workflowData?.[0]?.[0]?.json).toMatchObject({
			id: 'msg-1',
			type: 'form.submission.created',
		});
	});
});
