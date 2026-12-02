# Changelog

## 0.2.1

Verifies PageWeave's Standard Webhooks deliveries.

- Replace the removed `X-Webhook-Signature`/`X-Webhook-Event` scheme with
  `webhook-id`, `webhook-timestamp`, and `webhook-signature`
  (HMAC-SHA256 over `id.timestamp.raw_body`, `v1` base64, `whsec_` secret).
- Reject timestamps outside a five-minute tolerance and compare in constant
  time.
- Read `id`, `type`, and `timestamp` from the body. Emit `id` and `type`;
  keep `event` and `delivery_id` as aliases for existing workflows.
- Deduplicate on `webhook-id`.
- Accept pre-Standard-Webhooks hex secrets, which PageWeave still signs with
  the same base64-decoded key.

## 0.2.0

Adds the `Simplify` option to read operations.

- Submission, Table, and Webhook **Get** and **Get Many** return a compact
  shape when **Simplify** is on. It is off by default, so existing workflows
  keep the raw API response.
- The simplified shapes keep identifiers and the fields workflows branch on;
  raw output still exposes every field, including uploads and spam signals.

## 0.1.2

Fixes webhook re-registration after a workflow is deactivated.

- The trigger uses a fresh create `Idempotency-Key` per webhook lifecycle.
  PageWeave replays a POST response for 24 hours, so reactivating a workflow
  replayed the ID of the endpoint that deactivation had deleted and the
  follow-up PATCH returned 404.
- Secret rotation uses a unique key per call instead of replaying an earlier
  rotation response.

## 0.1.1

Fixes the PageWeave Trigger Website picker.

- Register `searchWebsites` on the trigger node. Selecting a website from the
  list no longer fails with "no listSearch method named searchWebsites".
- Add a description test that fails when a resource locator names a
  `listSearch` method the node does not declare.

## 0.1.0

First public release. Documentation: https://pageweave.dev/docs/n8n

- API key help now reflects user-level read/write scopes instead of website scoping
- n8n Cloud availability documented as dependent on verification
- Same node surface as 0.0.1

## 0.0.1

Validates npm trusted publishing and provenance.

- `PageWeave API` credential with a live credential test against `GET /api/v1/me`
- `PageWeave` action node
  - Submission: Get, Get Many, Update, Delete
  - Form: Get, Get Many
  - Table: Get, Get Many, Create, Update, Delete
  - Row: Get, Get Many, Create, Update, Delete, Import, Export
  - Webhook: Get, Get Many, Create, Update, Delete, Rotate Secret, Send Test, Get Many Deliveries, Get Delivery, Redeliver
  - Custom API Call: any relative `/api/v1` path
- `PageWeave Trigger` node
  - Automatic webhook registration, activation, configuration sync, and deletion
  - Endpoint adoption by URL with signing secret rotation after static data loss
  - Re-enables webhooks that PageWeave auto-disabled after delivery failures
  - HMAC-SHA256 signature verification over the raw body
  - Test mode with a separate endpoint and test delivery support
  - Delivery ID deduplication when `X-Webhook-Delivery-Id` is present
- Cursor pagination with Return All and Limit
- CSV row export to binary data and CSV row import with asynchronous polling
- RFC 9457 problem mapping with PageWeave request IDs
- Automatic retries for `429`, `503`, and concurrent idempotency `409` responses
- Automatic `Idempotency-Key` on POST requests
