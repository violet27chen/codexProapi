# Codex Pro API

Exposes Codex models discovered dynamically from your account as an OpenAI-compatible API so you can use it in Cline, Cursor, or any client that supports OpenAI-style endpoints. Supports Chat Completions (/v1/chat/completions), the Responses API (/v1/responses), and image generation (/v1/images/generations) when an image model is available.

For Chinese documentation, please see README.zh-CN.md.

---

## Core Features

- Multi-Account Round-Robin & Failover: Automatically rotates through configured accounts for requests. If one account fails, the proxy immediately retries the request using the next available account.
- Block Accounts: Block an account from the account list. The persistent block excludes it from chat, image generation, model probes, usage checks, and automatic token refresh.
- Independent Account Proxy: Allows configuring a separate proxy server (supporting HTTP, HTTPS, SOCKS) for each individual account. Calls to the Codex backend and token refresh operations will be routed through the bound proxy.
- Token Auto Refresh: Periodically refreshes OAuth access tokens in the background based on a configurable interval (minimum 5 minutes). Restores failed or rate-limited accounts back to the active pool once their tokens are successfully refreshed.
- Batch Account Import: Supports importing multiple accounts at once by uploading a text file (.txt) containing a list of Refresh Tokens (one per line) or directly pasting them into the batch import interface.
- Rich Interactive Dashboard: Manage accounts, configure independent proxies, monitor real-time requests, inspect detailed logs, probe model availability, and view usage statistics.
- Bilingual Interface: Full support for both English and Simplified Chinese in both the user interface and system logs.

---

## Architecture

![Codex Pro API architecture](architecture-en.png)

Clients (Cline, Cursor, etc.) call the OpenAI-compatible API; this service round-robins requests using configured Codex accounts and forwards them to the Codex backend (chatgpt.com), optionally routing through account-specific proxy servers.

---

## Screenshots

**Accounts — add Codex accounts via OAuth Login, configure independent proxies, or perform batch imports:**

![Accounts](accounts.png)

**Models — view available models, status, latencies, and quota:**

![Models](models.png)

---

## How to get started

### Option 1: Local CLI

Requires Node.js ≥ 18. Clone, install, and start:

```bash
git clone https://github.com/violettoolssite/codexProapi.git
cd codexProapi
npm install
npm start
```

Open `http://localhost:1455` to add accounts. Accounts and settings are stored in the local `data/` directory.

### Option 2: Docker Compose

Requires Docker Engine and Docker Compose. From the project root, run:

```bash
docker compose up -d --build
```

Open `http://localhost:1455` to add accounts. Accounts, settings, and usage data are stored in the `codex-data` named volume. Inspect status and logs with:

```bash
docker compose ps
docker compose logs -f
```

Update with `git pull && docker compose up -d --build`. Stop the service while preserving data with `docker compose down`. Removing the named volume permanently deletes the accounts and related data.

When serving through a domain or reverse proxy, set `PUBLIC_URL` to the full externally accessible URL before starting (for example, `https://api.example.com`) so OAuth uses the correct callback address. Account tokens are stored in the persistent volume; secure access to the Docker host and volume.

Strongly recommended for production: set `ADMIN_PASSWORD` (≥ 16 chars) in compose.yaml or a `.env` file to gate the management dashboard. Leave it unset for local dev (skips authentication).

---

## Client Configuration (Cline, Cursor, etc.)

Configure your client using the following settings:

| Setting | Value |
|---------|-------|
| Base URL | http://localhost:1455/v1 (must include /v1; or your custom host/port + /v1) |
| Model | Any model returned by `GET /v1/models`; choose a default in System Settings or pass a model ID in each request |
| API Key | A client key created on the API Keys page when gateway authentication is enabled |

### OpenAI request formats

Chat Completions uses `messages` at `/v1/chat/completions`; the Responses API uses text/image `input` at `/v1/responses` and supports function tools, including tool-result follow-up turns. Non-streaming requests return a standard `response` object, and `stream: true` returns Responses events. Built-in tools (such as web search) and parallel tool calls are not supported.

```bash
# Chat Completions
curl http://localhost:1455/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"dynamically-discovered-model-id","messages":[{"role":"user","content":"Hello"}],"stream":false}'

# Responses API
curl http://localhost:1455/v1/responses \
  -H "Content-Type: application/json" \
  -d '{"model":"dynamically-discovered-model-id","input":"Hello","stream":false}'
```

### Steps:

1. Add accounts at http://localhost:1455/ on the Accounts page via OAuth login, manual JSON input, Batch Import, or **Log in with Local Codex** to start `codex login`. After login succeeds, it automatically imports the local Codex session; an existing authenticated session is reused directly.
2. If needed, click Modify next to the account in the proxy column to bind a dedicated proxy (e.g. http://127.0.0.1:7890).
3. Configure `ADMIN_PASSWORD`, sign in to the admin console, and create a key on the API Keys page. The full key appears only at creation. Copy it into your client along with the Base URL, or pass it in the `Authorization: Bearer <API_KEY>` header.
4. Send requests normally. The proxy handles routing, rotation, and auto-refresh behind the scenes.

After creating the first key, gateway requests require a valid key. When upgrading from a legacy shared key, create new client keys and update your clients. If every key has expired or been revoked, create a new key in the admin console to resume access.

In Usage & Logs, filter gateway usage by day or month in Asia/Shanghai time and by client API key. Existing upstream account totals and quotas appear on the same page.

---

## Proxy and Token Refresh Management

### VPN and Per-Account Proxy

If you encounter region restrictions or access denied errors, you have two options:
1. Global VPN: Ensure your system-wide VPN is active and correctly routing traffic. OpenAI's login page must also go through the VPN.
2. Per-Account Proxy: Bind a dedicated proxy URL (HTTP, HTTPS, or SOCKS) to the account directly. Both background requests and token refresh requests for that account will be securely routed through the configured proxy.

### Token Auto Refresh

Configurable under System Settings. The scheduler runs periodically in the background (minimum interval of 5 minutes).
- Successfully refreshed accounts will be automatically unmarked from the unavailable list.
- A "Refresh Now" button is available on the settings page to manually trigger a token refresh cycle for all accounts.

### Batch Import

Located on the Accounts page under the "Batch Import" button.
- Accepts raw text input or file uploads (.txt) containing one Refresh Token per line.
- The server will sequentially exchange each Refresh Token for an access token, extract account details, and save them automatically.

---

## WorkBuddy Accounts

Besides Codex accounts, the service can also connect WorkBuddy / CodeBuddy accounts and route chat requests to WorkBuddy models:

- **Browser authorization**: open "Accounts -> WorkBuddy Accounts" and click "+ Add WorkBuddy Account", pick the China edition (codebuddy.cn) or Global edition (workbuddy.ai) and click "Start WorkBuddy Authorization". The page polls automatically and adds the account once login completes. Global accounts that require a registration region will prompt for it, then finish activation and claim the one-time trial credit automatically.
- **Model routing**: models are prefixed with `cn:` / `global:` (for example `cn:glm-5.4`, `global:gpt-5.6-sol`). The model catalog is fetched dynamically from WorkBuddy and shown on the Models page and in `/v1/models`; all other models keep using Codex accounts or upstream providers.
- **API compatibility**: `/v1/chat/completions`, `/chat/completions`, `/v1/responses`, `/responses` and `/v1/messages` all accept WorkBuddy models, with streaming, tool calls, reasoning content and usage tracking.
- **Account management**: WorkBuddy accounts are managed on a dedicated "Accounts -> WorkBuddy Accounts" page, fully separate from Codex accounts, and support blocking, deleting, renaming and per-account proxies. Token auto-refresh uses the region-specific refresh endpoint, and upstream `14003` (model busy) only cools down that account+model pair and returns `429` with `Retry-After`.

> WorkBuddy refresh tokens are not interchangeable with OpenAI tokens and are excluded from Codex batch export.

---

## Troubleshooting

### Region not supported or access_denied when logging in

- Ensure the login page uses the VPN: When clicking "Login with Codex", you are redirected to the OpenAI login page, which must also go through your VPN.
- Try another VPN node: Some servers may leak DNS/IP or be flagged. Try using reliable US or EU nodes.
- Use pasting auth.json: If login succeeds on another machine, retrieve its auth.json file (Windows: %USERPROFILE%\.codex\auth.json), copy the content, and paste it under Accounts -> Add account -> Paste JSON.

### Backend 400 "Missing required parameter: tool..."

If client tools or function-calling cause a 400 error, disable tools/function-calling in the client or switch to chat-only mode. The proxy automatically injects tool_choice: none when no tools are present, but some clients send custom tools formats that might trigger backend rejections.

### Request returns "fetch failed" / proxy_error

- Verify accounts: Ensure at least one account is active and verified.
- Verify connectivity: Check if the server machine can reach chatgpt.com via `curl -I https://chatgpt.com`. If it times out, bind a proxy to your accounts or enable a global VPN.

---

## Claude Messages Compatibility

`POST /v1/messages` accepts Claude Messages request format. Authenticate with `Authorization: Bearer <API_KEY>` or `x-api-key: <API_KEY>`. Responses use the OpenAI `chat.completion` or `chat.completion.chunk` format.

```bash
curl -X POST http://localhost:1455/v1/messages \
  -H "Content-Type: application/json" \
  -H "x-api-key: <API_KEY>" \
  -d '{"model":"dynamically-discovered-model-id","max_tokens":1024,"system":"You are a helpful assistant.","messages":[{"role":"user","content":"Hello"}],"stream":false}'
```

---

## Image Generation

POST /v1/images/generations is available only when the upstream catalog contains an image model. It is OpenAI-compatible and powered by picture_v2 system hints.
- Image models are discovered dynamically from the upstream model catalog and account capabilities. If no image model is available, the endpoint does not guess a model and returns 503.
- Output: Returns a local proxy URL with a 30-minute browser cache.

Request Example:
```bash
curl -X POST http://localhost:1455/v1/images/generations \
  -H "Content-Type: application/json" \
  -d '{"prompt":"a cat","n":1,"size":"1024x1024"}'
```

Parameters: model, prompt, n (1-10), size, quality, output_format, background, moderation.

---

## License

MIT.
