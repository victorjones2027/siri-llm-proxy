# siri-llm-proxy

**English** | [简体中文](./README.zh-CN.md)

> **Zero iOS Apps · No VPN Required on iPhone · Call Overseas LLMs (Google Gemini / DeepSeek / OpenAI-compatible) Natively via Siri**

Built upon the China-region iOS Qianwen protocol research from [SirilLM/siri-llm](https://github.com/SirilLM/siri-llm) (MIT License), `siri-llm-proxy` re-architects the entire workflow into a **zero-dependency standalone Node.js server + Cloudflare Workers setup**:

- **No iOS proxy apps required**: Works without Surge, Loon, Quantumult X, Stash, or Shadowrocket.
- **No VPN required on iPhone**: Install a single native iOS `.mobileconfig` profile (self-signed Root CA + Cloudflare Worker DoH) and use **Google Vertex AI (`gemini-3.5-flash` + Google Search Grounding + `gemini-nano-banana-3` image generation & album photo editing)** directly from Siri over both Wi-Fi and 5G cellular.
- **Seamless VPN coexistence**: Also works cleanly when a VPN (such as Karing) is enabled — generated/edited images are hosted directly under `prod-yabuli.qianwen.com`, requiring no extra OSS routing rules.

---

## Architecture

```text
┌──────────────────────────────────────────────────────────────────────┐
│  iPhone (Zero apps installed — 1 native .mobileconfig profile only)  │
│  ├─ Self-signed Root CA (generated locally; private key stays local) │
│  └─ Native iOS DoH (Cloudflare Worker DoH; rewrites Qianwen only)    │
└───────────────────────────────┬──────────────────────────────────────┘
                                │ HTTPS (HTTP/2, port 443)
                                ▼
┌──────────────────────────────────────────────────────────────────────┐
│  Public VPS (Zero-dependency Node.js proxy: siri-llm-proxy)          │
│  ├─ Intercepts prod-yabuli.qianwen.com (Siri / Compose / Vision / Img)│
│  ├─ Intercepts oauth2-open.qianwen.com (Settings account display)    │
│  ├─ Transparently proxies unmatched paths via public DNS (loop-safe) │
│  └─ Enforces JWT sub allowlist + Host allowlist + rate limiting      │
└───────────────────────────────┬──────────────────────────────────────┘
                                │ HTTPS + X-Relay-Secret
                                ▼
┌──────────────────────────────────────────────────────────────────────┐
│  Private Cloudflare Worker Relay (deploy/cloudflare-gemini-relay.mjs)│
│  ├─ /oauth2/token  -> oauth2.googleapis.com (GCP SA JWT exchange)    │
│  ├─ /vertex/...    -> aiplatform.googleapis.com (Vertex AI native)   │
│  └─ /v1beta/...    -> generativelanguage.googleapis.com              │
└───────────────────────────────┬──────────────────────────────────────┘
                                ▼
     Google Vertex AI (Gemini 3.5 Flash + Google Search + Nano Banana 3)
                 or DeepSeek / any OpenAI-compatible API
```

### How It Achieves "Zero Apps + No VPN" on iPhone

1. **No Paid Proxy App**: Uses an all-in-one iOS `.mobileconfig` combining `com.apple.dnsSettings.managed` (encrypted DoH) and `com.apple.security.root` (your private Root CA). The DoH Worker runs on standard port `443` over HTTP/2 with a publicly trusted TLS certificate, rewriting `A` records for Qianwen domains to your VPS IP while returning `NODATA` for `AAAA` and `HTTPS (65)` queries so iOS 5G/IPv6 cannot bypass it. All other domains are forwarded directly to AliDNS DoH with zero speed penalty.
2. **No VPN Needed for Overseas Models**: Even if your VPS is hosted in mainland China, outbound Vertex AI and OAuth2 requests are routed through your private `X-Relay-Secret`-authenticated Cloudflare Worker relay — keeping the iPhone completely VPN-free.
3. **Two-Stage Anti-Timeout Image Streaming + Same-Host Image Serving**: When `gemini-nano-banana-3` is triggered for text-to-image or album photo editing, the proxy immediately emits the `image_generator_call.generating` SSE frame to prevent Siri's ~10s TTFB timeout, then serves the finished image directly from `prod-yabuli.qianwen.com`.

---

## Features

- **Native Vertex AI Streaming + Live Google Search Grounding**: Streams directly from `:streamGenerateContent?alt=sse`, combining `{ googleSearch: {} }` and `functionDeclarations` (`generate_image`) in the same request. Supports `thinkingConfig: { thinkingLevel: "LOW" }` to keep Siri TTFT around 1–3 seconds.
- **Text-to-Image & Album Photo Editing**: Built-in `generate_image` tool backed by `gemini-nano-banana-3` for generating images or editing photos directly from your iOS Photos library.
- **Full iOS Feature Coverage (Individually Toggleable)**:
  - `ENABLE_CHAT=1`: Siri Q&A and multi-turn follow-up with conversation & photo memory
  - `ENABLE_COMPOSE=1`: iOS Writing Tools ("Compose") with automatic body + 3 refinement suggestions
  - `ENABLE_VISION=1`: iOS Visual Intelligence (camera & photo understanding)
  - `ENABLE_ACCOUNT=1`: Custom model name display in iOS Settings (e.g. `gemini-3.5-flash` or `deepseek-flash · ¥balance`)
- **Zero External Dependencies**: Pure Node.js 20+ built-ins (`node:http2`, `node:crypto`, `node:tls`, `node:dns`), including a zero-dependency GCP Service Account RS256 OAuth2 JWT signer and token cache.
- **Defense-in-Depth Security**:
  - Qianwen JWT `sub` allowlist (`ALLOWED_QIANWEN_SUBS`) locks your public server strictly to your own account;
  - Strict Host allowlist + per-IP rate limiting;
  - Cloudflare Worker relay requires `X-Relay-Secret` (returns `404` otherwise);
  - Root CA private key (`certs/ca.key`) never leaves your local machine; logs auto-redact secrets.

---

## Project Structure

```text
siri-llm-proxy/
├── src/
│   ├── index.mjs                      # Entrypoint (HTTPS HTTP/2 + HTTP/1.1 proxy)
│   ├── server.mjs                     # Core router (streaming SSE, 2-stage image gen, passthrough)
│   ├── llm.mjs                        # Vertex AI native (with Google Search) & OpenAI-compatible client
│   ├── vertex-auth.mjs                # Zero-dependency GCP Service Account RS256 OAuth2 JWT auth
│   ├── image.mjs                      # Text-to-image / photo editing (Nano Banana 3) & in-memory store
│   ├── session.mjs                    # Multi-turn conversation & photo memory
│   ├── balance.mjs                    # Account display rendering & DeepSeek balance lookup
│   ├── doh.mjs                        # Zero-dependency RFC 8484 DoH wire-format engine
│   ├── upstream-dns.mjs               # Dedicated public DNS resolver (prevents proxy loops)
│   ├── passthrough.mjs                # Transparent HTTPS passthrough
│   ├── security.mjs                   # JWT sub / IP / UA allowlist & rate limiter
│   ├── config.mjs                     # Environment configuration loader
│   ├── logger.mjs                     # Secret-redacting leveled file logger
│   └── protocol/                      # Siri / Writing Tools / Visual Intelligence protocol codecs
├── deploy/
│   ├── cloudflare-doh-worker.mjs      # Cloudflare Worker private DoH (no-app / no-VPN on iPhone)
│   ├── cloudflare-gemini-relay.mjs    # Cloudflare Worker private Google Vertex AI / Gemini relay
│   └── siri-llm-proxy.service         # Linux systemd unit file
├── scripts/
│   ├── generate-certs.mjs             # Generates iOS-compliant Root CA & 365-day SAN server cert
│   ├── generate-mobileconfig.mjs      # Generates combined Root CA + DoH iOS .mobileconfig profile
│   ├── acme-dns01.mjs                 # Pure Node.js ACME v2 DNS-01 certificate helper (optional)
│   └── verify-remote.mjs              # Remote end-to-end verification script
└── test/
    ├── unit.test.mjs                  # Unit tests
    └── e2e.test.mjs                   # Local live HTTPS end-to-end tests
```

---

## Quick Deployment Guide

### Step 1: Generate Local Root CA & Server Certificate

```bash
# Creates ./certs/ca.crt, ./certs/ca.key (keep local only!), ./certs/server.crt, ./certs/server.key
node scripts/generate-certs.mjs
```

### Step 2: Deploy Two Cloudflare Workers (Free Tier Friendly)

1. **Private DoH Worker (`deploy/cloudflare-doh-worker.mjs`)**:
   - Bind a custom subdomain (e.g. `edge.example.com`; avoid `doh.`/`dns.` prefixes).
   - Configure environment variables:
     - `TARGET_IPV4`: your VPS public IP (e.g. `203.0.113.10`)
     - `DOH_PATH`: a random secret path (e.g. `/q/<32-hex-chars>`, avoiding `/dns-query` to prevent WAF blocks)
2. **Private Google API Relay Worker (`deploy/cloudflare-gemini-relay.mjs`, optional if your VPS can reach Google directly or you only use DeepSeek)**:
   - Bind a custom subdomain (e.g. `gm.example.com`).
   - Set Worker Secret `RELAY_SECRET` to a strong random string.

### Step 3: Deploy on Your Linux VPS (Node.js 20+)

```bash
# 1. Upload code to /opt/siri-llm-proxy along with ONLY server.crt and server.key (never upload ca.key)
# 2. Copy .env.example to /etc/siri-llm-proxy.env (chmod 600) and fill in your model settings
#    - For Vertex AI: create a least-privilege GCP Service Account with ONLY roles/aiplatform.user,
#      and save its JSON key to /etc/siri-llm-proxy-gcp.json (chmod 600)
# 3. Install and start the systemd service
cp deploy/siri-llm-proxy.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now siri-llm-proxy
systemctl status siri-llm-proxy
```

> After your first Siri request from iPhone, check `/var/log/siri-llm-proxy/proxy-YYYY-MM-DD.log` for `sub=...`, add it to `ALLOWED_QIANWEN_SUBS` in `/etc/siri-llm-proxy.env`, and restart the service so only your account is accepted.

### Step 4: Generate & Install the iOS `.mobileconfig` Profile

```bash
node scripts/generate-mobileconfig.mjs \
  --ca ./certs/ca.crt \
  --doh-url https://edge.example.com/q/YOUR_RANDOM_SECRET \
  --server-ip 203.0.113.10 \
  --out ./siri-llm-proxy.mobileconfig
```

1. Send `siri-llm-proxy.mobileconfig` to your iPhone (via AirDrop or a temporary link) and install it in **Settings > General > VPN & Device Management**.
2. Enable your private DoH profile under **Settings > General > VPN & Device Management > DNS**.
3. Enable full trust for **Siri LLM Proxy Root CA** under **Settings > General > About > Certificate Trust Settings**.
4. Open **Settings > Apple Intelligence & Siri > Qianwen** — seeing `gemini-3.5-flash` confirms everything is live with no VPN needed.

### Optional: Coexisting with a VPN App (e.g. Karing)

When an iOS VPN is active, it overrides system DoH. Add two rules in your VPN client to keep everything working seamlessly:
- **Static IP**: map `prod-yabuli.qianwen.com` and `oauth2-open.qianwen.com` to your VPS public IP.
- **Direct Routing**: route both domains as **DIRECT** (with inbound domain resolution & DNS routing enabled).
- *(No extra OSS domain rule is needed since generated/edited images are served directly from `prod-yabuli.qianwen.com`.)*

---

## Local Tests

```bash
# Run unit tests
node --test test/unit.test.mjs

# Run local live HTTPS end-to-end tests (requires DEEPSEEK_API_KEY env var)
node test/e2e.test.mjs
```

---

## Credits & License

- Licensed under the [MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE) (`SPDX-License-Identifier: LicenseRef-MITNC-1.0`).
- China-region iOS Qianwen protocol reverse-engineering, SSE frame format, Writing Tools, and Visual Intelligence prompts are adapted from [SirilLM/siri-llm](https://github.com/SirilLM/siri-llm) (MIT License). Special thanks to the original authors and contributors!
