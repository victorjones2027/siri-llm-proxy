/**
 * Cloudflare Worker: 私有 Google Vertex AI / Gemini 官方 API 转发器（原生流式 SSE 透传）
 *
 * 路由映射（均强制校验 X-Relay-Secret === env.RELAY_SECRET，否则 404）：
 * - /oauth2/token -> https://oauth2.googleapis.com/token
 * - /vertex/...   -> https://aiplatform.googleapis.com/...
 * - /v1beta/...   -> https://generativelanguage.googleapis.com/v1beta/...
 */

export default {
	async fetch(request, env) {
		const secret = env?.RELAY_SECRET || "";
		const provided = request.headers.get("X-Relay-Secret") || "";
		if (!secret || provided !== secret) {
			return new Response("Not Found", { status: 404 });
		}

		const url = new URL(request.url);
		let upstreamUrl = "";
		if (url.pathname === "/oauth2/token") {
			upstreamUrl = `https://oauth2.googleapis.com/token${url.search}`;
		} else if (url.pathname.startsWith("/vertex/")) {
			upstreamUrl = `https://aiplatform.googleapis.com/${url.pathname.slice("/vertex/".length)}${url.search}`;
		} else if (url.pathname.startsWith("/v1beta/")) {
			upstreamUrl = `https://generativelanguage.googleapis.com${url.pathname}${url.search}`;
		} else {
			return new Response("Not Found", { status: 404 });
		}

		const headers = new Headers();
		for (const [k, v] of request.headers.entries()) {
			const lower = k.toLowerCase();
			if (
				lower === "host" ||
				lower === "x-relay-secret" ||
				lower.startsWith("cf-") ||
				lower === "x-forwarded-for" ||
				lower === "x-forwarded-proto" ||
				lower === "x-real-ip"
			) {
				continue;
			}
			headers.set(k, v);
		}

		const upstreamRes = await fetch(upstreamUrl, {
			method: request.method,
			headers,
			body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
		});

		const resHeaders = new Headers(upstreamRes.headers);
		resHeaders.delete("content-encoding");
		resHeaders.delete("content-length");
		resHeaders.set("Cache-Control", "no-store");

		return new Response(upstreamRes.body, {
			status: upstreamRes.status,
			statusText: upstreamRes.statusText,
			headers: resHeaders,
		});
	},
};
