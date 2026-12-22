import crypto from "node:crypto";
import { readFileSync } from "node:fs";

/**
 * 零依赖 Google Cloud Service Account RS256 OAuth2 Access Token 管理器。
 * 支持自定义 tokenUrl（如通过私有 Cloudflare Worker 转发 https://oauth2.googleapis.com/token）及额外请求头。
 */
export class VertexAuthClient {
	constructor({ saFile, tokenUrl = "", extraHeaders = {}, logger } = {}) {
		this.saFile = saFile;
		this.sa = saFile ? JSON.parse(readFileSync(saFile, "utf8")) : null;
		this.tokenUrl = tokenUrl || this.sa?.token_uri || "https://oauth2.googleapis.com/token";
		this.extraHeaders = extraHeaders;
		this.logger = logger;
		this.cachedToken = "";
		this.expiresAt = 0;
		this.inflight = null;
	}

	get projectId() {
		return this.sa?.project_id || "";
	}

	async getAccessToken() {
		if (!this.sa) throw new Error("未配置 Google Cloud 服务账号 JSON 文件（GCP_SA_FILE）");
		if (this.cachedToken && Date.now() < this.expiresAt - 120_000) {
			return this.cachedToken;
		}
		if (this.inflight) return this.inflight;

		this.inflight = (async () => {
			try {
				const now = Math.floor(Date.now() / 1000);
				const b64u = obj => Buffer.from(JSON.stringify(obj)).toString("base64url");
				const header = b64u({ alg: "RS256", typ: "JWT" });
				const claim = b64u({
					iss: this.sa.client_email,
					scope: "https://www.googleapis.com/auth/cloud-platform",
					aud: this.sa.token_uri || "https://oauth2.googleapis.com/token",
					exp: now + 3600,
					iat: now,
				});
				const sig = crypto.sign("RSA-SHA256", Buffer.from(`${header}.${claim}`), this.sa.private_key).toString("base64url");
				const res = await fetch(this.tokenUrl, {
					method: "POST",
					headers: {
						"Content-Type": "application/x-www-form-urlencoded",
						...this.extraHeaders,
					},
					body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${header}.${claim}.${sig}`,
					signal: AbortSignal.timeout(15_000),
				});
				const text = await res.text();
				if (!res.ok) {
					throw new Error(`换取 Google OAuth2 Token 失败 (HTTP ${res.status}): ${text.slice(0, 200)}`);
				}
				const json = JSON.parse(text);
				if (!json.access_token) throw new Error("Google OAuth2 响应缺少 access_token");
				this.cachedToken = json.access_token;
				this.expiresAt = Date.now() + (Number(json.expires_in) || 3600) * 1000;
				this.logger?.debug(`Vertex AI OAuth2 Token 已刷新（有效期 ${json.expires_in || 3600}s）`);
				return this.cachedToken;
			} finally {
				this.inflight = null;
			}
		})();

		return this.inflight;
	}
}
