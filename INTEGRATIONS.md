# Integrating with `clanker-mail`

This document specifies how external services connect to a self-hosted `clanker-mail` Worker for receive-only or two-way email integrations—without requiring users to manually copy-paste `API_TOKEN` or `WEBHOOK_URL`.

## Overview

A typical integration flow:

1. **Pair via email code** (`POST /pair/start` → user emails the code from an `ACCESS_EMAILS` address → `POST /pair/poll`) requesting either `scope: "read"` or `scope: "full"`.
2. **Check capabilities** via `GET /api/status` (`features` includes `"webhooks"` and `"scopes"`, `api_version >= 7`).
3. **Subscribe to push events** via `POST /api/webhooks` with a Standard Webhooks signing secret (`whsec_<base64>`).
4. **Verify incoming webhooks** using `webhook-id`, `webhook-timestamp`, and `webhook-signature` (`v1,<base64>`).
5. **Disconnect cleanly** by calling `DELETE /api/devices/self` (which revokes the device token and automatically deletes all webhooks owned by that device).

All `/api/*` requests require `Authorization: Bearer <token>` and HTTPS.

---

## 1. Capability Discovery

`GET /api/status`

```json
{
  "address": "agent@example.com",
  "addresses": ["agent@example.com"],
  "from_name": "Agent",
  "api_version": 7,
  "features": [
    "devices",
    "drafts",
    "scopes",
    "setup-check",
    "webhooks"
  ],
  "webhooks": 1,
  "webhook_configured": true,
  "webhook_signed": true,
  "auth": {
    "kind": "device",
    "device_id": "dev_...",
    "device_name": "My Service",
    "scope": "read"
  }
}
```

Check `features.includes("webhooks")` and `features.includes("scopes")` to detect support.

---

## 2. Scoped Email-Code Pairing

Pairing is unauthenticated and requires `ACCESS_EMAILS` to be configured on the Worker (otherwise `POST /pair/start` returns `409` with `code: "PAIRING_UNAVAILABLE"`).

### Start pairing

`POST /pair/start`

```json
{
  "name": "My Integration",
  "scope": "read"
}
```

- `name` *(optional)*: Display name shown in `clanker-mail devices` and login alert emails.
- `scope` *(optional)*: `"read"` or `"full"` (default: `"full"`). Invalid values return `400`.

Response (`200 OK`):

```json
{
  "code": "ABCD-EFGH",
  "poll_secret": "cfp_...",
  "address": "agent@example.com",
  "device_name": "My Integration",
  "scope": "read",
  "expires_at": "2026-01-01T00:10:00.000Z",
  "interval_ms": 2000,
  "max_wait_ms": 25000
}
```

Instruct the user to send an email with subject `ABCD-EFGH` to `address` from an address listed in their `ACCESS_EMAILS` (with passing DMARC).

### Poll for approval

`POST /pair/poll`

```json
{
  "poll_secret": "cfp_...",
  "wait_ms": 25000
}
```

- `wait_ms` *(optional)*: Long-poll up to `max_wait_ms` so approval returns immediately.
- **Pending (`200 OK`):** `{ "status": "pending", "expires_at": "..." }`
- **Expired / already claimed (`410 Gone`):** `{ "status": "expired", "code": "PAIRING_EXPIRED", "error": "..." }`
- **Approved (`200 OK`, returned once):**

```json
{
  "status": "approved",
  "device_id": "dev_...",
  "device_name": "My Integration",
  "scope": "read",
  "token": "cm_...",
  "approved_by": "owner@example.org",
  "address": "agent@example.com"
}
```

Store `token` securely; it is never returned again.

### Disconnect / self-revoke

`DELETE /api/devices/self` (or `DELETE /api/devices/<own-device-id>`)

Revokes the calling device's token and atomically deletes all webhooks registered by that device. Returns:

```json
{ "revoked": "dev_...", "self": true }
```

---

## 3. Scopes (`read` vs `full`)

| Endpoint | `read` | `full` |
|---|---|---|
| `GET /api/status`, `/api/messages*`, `/api/threads/:id`, `/api/drafts*`, `/api/devices` | Allowed (`GET /api/messages/:id` does **not** mark `is_read = 1`) | Allowed |
| `GET / POST / DELETE /api/webhooks[/:id]` and `POST /api/webhooks/:id/test` | Allowed (own device's webhooks only) | Allowed (own device's webhooks only; admin sees all) |
| `DELETE /api/devices/self` (or own `device_id`) | Allowed | Allowed |
| `POST /api/send`, `POST /api/drafts/:id/send` | `403 INSUFFICIENT_SCOPE` | Allowed |
| `POST / PATCH / DELETE /api/drafts*` | `403 INSUFFICIENT_SCOPE` | Allowed |
| `PATCH / DELETE /api/messages/:id`, `POST /api/messages/bulk` | `403 INSUFFICIENT_SCOPE` | Allowed |
| `POST /api/setup-check`, `POST /api/webhook/test` | `403 INSUFFICIENT_SCOPE` | Allowed |
| `DELETE /api/devices/<other-id>` | `403 INSUFFICIENT_SCOPE` | Allowed |
| `POST /api/devices` (minting without pairing) | `403 INSUFFICIENT_SCOPE` | Admin `API_TOKEN` only (`403 ADMIN_ONLY` for devices) |

`403` scope error shape:

```json
{
  "error": "sending email requires 'full' scope (this token has 'read' scope)",
  "code": "INSUFFICIENT_SCOPE"
}
```

---

## 4. Device-Owned Webhooks API

Webhooks registered through `/api/webhooks` are owned by the calling device (or `device_id: null` when created with the admin `API_TOKEN`). Devices can only list, test, or delete their own webhooks.

### Register a webhook

`POST /api/webhooks`

```json
{
  "url": "https://hooks.example.org/clanker-mail",
  "secret": "whsec_<base64-encoded-16-to-64-bytes>",
  "events": ["email.received", "draft.created", "draft.updated"]
}
```

- `url` *(required)*: Public `https://` URL (max 2048 chars). Plaintext `http://`, embedded credentials (`user:pass@`), loopback, RFC 1918 private ranges, link-local / cloud metadata IPs, IPv4-mapped IPv6, and `.local` / `.internal` hostnames are rejected (`400`).
- `secret` *(required)*: Standard Webhooks secret: `whsec_` followed by standard base64 encoding 16–64 raw key bytes (max 256 chars total). Stored write-only and never returned by any endpoint.
- `events` *(optional)*: Non-empty subset of:
  - `email.received` *(default)*
  - `draft.created` *(default)*
  - `draft.updated` *(default)*
  - `draft.sent`
  - `draft.deleted`

Responses:
- `201 Created`: `{ "id": "...", "device_id": "dev_...", "url": "...", "events": [...], "created_at": "..." }`
- `409 Conflict` (`code: "WEBHOOK_EXISTS"`): This device already has a webhook registered for `url`.
- `429 Too Many Requests` (`code: "WEBHOOK_LIMIT"`): Exceeded limit (max **5** webhooks per device, **20** total across the Worker).

### List, test, and delete webhooks

- `GET /api/webhooks` → `{ "webhooks": [ { "id", "device_id", "url", "events", "created_at" } ] }`
- `POST /api/webhooks/:id/test` → sends a signed `webhook.test` event (no retry); returns `200` on 2xx upstream response or `502` otherwise.
- `DELETE /api/webhooks/:id` → `{ "deleted": "<id>" }` (`404` if not found or owned by another device).

---

## 5. Standard Webhooks Delivery & Verification

`clanker-mail` delivers JSON over `POST` following the [Standard Webhooks](https://www.standardwebhooks.com/) specification.

### Request headers

| Header | Value |
|---|---|
| `Content-Type` | `application/json; charset=utf-8` |
| `webhook-id` | Stable unique event ID (reused across retries) |
| `Idempotency-Key` | Same value as `webhook-id` |
| `webhook-timestamp` | Unix timestamp in seconds (string) |
| `webhook-signature` | `v1,<base64(HMAC-SHA256(key, "${webhook-id}.${webhook-timestamp}.${rawBody}"))>` |
| `X-Clanker-Mail-Event` | Event name (e.g. `email.received`, `draft.created`) |

Where `key = base64decode(secret.slice(6))` (strip `whsec_` prefix, then base64-decode).

### Verification steps

1. Reject if `|now - int(webhook-timestamp)| > 300` seconds (replay window).
2. Deduplicate using `webhook-id` (or `Idempotency-Key`).
3. Compute `expected = "v1," + base64(HMAC-SHA256(key, "${webhook-id}.${webhook-timestamp}.${rawBody}"))`.
4. Compare against space-delimited entries in `webhook-signature` using a constant-time comparison.

### Delivery semantics

- **Redirects:** Not followed (`redirect: "manual"`); 3xx responses are treated as delivery failures.
- **Timeout & retries:** 10-second timeout per attempt; retries once after 250ms on HTTP `429`, `5xx`, or network/timeout errors (reusing the same `webhook-id` and `Idempotency-Key`, re-signed with a fresh `webhook-timestamp`). `4xx` responses (other than `429`) are not retried.
- **Deduplication:** Inbound email redeliveries with an already-stored `Message-ID` do not emit duplicate `email.received` webhooks.
- **Body truncation:** `text` fields longer than `50,000` characters are truncated with a trailing notice pointing to `GET /api/messages/:id`.

---

## 6. Event Payloads

### `email.received`

`webhook-id`: `email.received:<message_id>`

```json
{
  "event": "email.received",
  "id": "msg_...",
  "thread_id": "thr_...",
  "from": "sender@example.org",
  "from_name": "Sender Name",
  "to": ["agent@example.com"],
  "cc": ["team@example.org"],
  "envelope_to": "agent@example.com",
  "subject": "Quarterly Review",
  "text": "Plain text body...",
  "snippet": "Plain text body...",
  "trusted": true,
  "dmarc": "pass",
  "received_at": "2026-01-01T12:00:00.000Z",
  "attachments": [
    {
      "index": 0,
      "filename": "report.pdf",
      "content_type": "application/pdf",
      "size": 12345
    }
  ]
}
```

Fetch full message content, raw `.eml`, HTML, or attachments via:
- `GET /api/messages/:id` (add `?peek=1` to avoid marking read on `full` tokens)
- `GET /api/messages/:id/raw`, `GET /api/messages/:id/html`, `GET /api/messages/:id/attachments/:index`
- `GET /api/threads/:thread_id`

### `draft.created` / `draft.updated` / `draft.sent` / `draft.deleted`

`webhook-id`:
- `draft.created:<draft_id>`
- `draft.updated:<draft_id>:<unique_id>`
- `draft.sent:<draft_id>`
- `draft.deleted:<draft_id>`

```json
{
  "event": "draft.created",
  "id": "drf_...",
  "to": ["sender@example.org"],
  "cc": [],
  "subject": "Re: Quarterly Review",
  "text": "Draft reply body...",
  "reply_to_id": "msg_...",
  "forward_id": null,
  "created_at": "2026-01-01T12:05:00.000Z",
  "updated_at": "2026-01-01T12:05:00.000Z"
}
```

`draft.sent` additionally includes `"message_id"` and `"thread_id"` of the sent message.

With a `full`-scoped token, an integration can surface agent drafts for human approval and then send or edit them:
- `POST /api/drafts/:id/send` (body `{}` or `{ "include_attachments": true }`)
- `PATCH /api/drafts/:id` / `DELETE /api/drafts/:id`
- `POST /api/send` (for direct replies/sends)

### `webhook.test`

`webhook-id`: `webhook.test:<unique_id>`

```json
{
  "event": "webhook.test",
  "address": "agent@example.com",
  "sent_at": "2026-01-01T12:00:00.000Z"
}
```

---

## 7. Static Env-Var Webhooks (Optional)

Operators can alternatively set `WEBHOOK_URL` (public `https://` URL) and optional `WEBHOOK_SECRET` directly in Cloudflare Worker Settings:

- If `WEBHOOK_SECRET` starts with `whsec_`, `webhook-signature` (Standard Webhooks) is sent.
- If `WEBHOOK_SECRET` is a plain string (not `whsec_`), `X-Clanker-Mail-Signature: sha256=<hex(HMAC-SHA256(secret, rawBody))>` is sent instead.
- Test with `POST /api/webhook/test` (requires `full` scope or admin `API_TOKEN`; returns `409 NOT_CONFIGURED` if `WEBHOOK_URL` is unset).

## Retrying a send

Check for `idempotency` in `GET /api/status` features before relying on this behavior. Older Workers can ignore unknown fields.

For `POST /api/send`, pass `Idempotency-Key` in the HTTP headers or `idempotency_key` in the JSON body. MCP `email_send` accepts the same JSON field. Use 1–128 ASCII letters, digits, dots, underscores, colons or hyphens. Pick a unique key per intended message.

```bash
clanker-mail send --to customer@example.net --subject "Order received" \
  --idempotency-key order-482-confirmation --body "Thanks for your order."
```

Within 24 hours of the first attempt, retry with the same authenticated device, Access identity or admin credential and the same payload. Object field order can change. Array order and attachment contents must match.

- A completed request returns the saved receipt without another send or quota charge.
- HTTP 409 with `IDEMPOTENCY_CONFLICT` means the payload differs.
- HTTP 409 with `SEND_PENDING` means dispatch is underway or the outcome is unknown. Check sent mail and retry with the same key after a short delay. A pending entry can persist until expiry if the provider or Worker failed during dispatch. A new key or a retry after expiry can send a duplicate.
- Validation and quota failures release the key. A keyed CLI forward fails if the original attachments cannot be included. It never retries with changed content.

The Worker stores a request digest and a receipt, including recipient addresses and subject, in SQLite. The hourly cleanup removes expired entries. This feature applies to direct sends, replies and forwards through `/api/send`. Draft sends use a separate endpoint.
