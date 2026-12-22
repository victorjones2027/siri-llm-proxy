import https from "node:https";

const HOP_BY_HOP = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"proxy-connection",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
]);

function filterHeaders(headers, extraDrop = []) {
	const out = {};
	const drop = new Set([...HOP_BY_HOP, ...extraDrop.map(h => h.toLowerCase())]);
	for (const [k, v] of Object.entries(headers ?? {})) {
		if (v === undefined) continue;
		if (k.startsWith(":")) continue;
		if (drop.has(k.toLowerCase())) continue;
		out[k] = v;
	}
	return out;
}

/**
 * 透明 HTTPS 反向代理透传到真实上游（强制通过公共 DNS 解析 IP，并保持原始 SNI 与 Host 头）。
 *
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 * @param {{ host: string, dnsResolver: import("./upstream-dns.mjs").UpstreamDnsResolver, bodyBuffer?: Buffer, logger?: object, timeoutMs?: number }} options
 */
export async function passthroughHttps(req, res, { host, dnsResolver, bodyBuffer, logger, timeoutMs = 45_000 }) {
	const targetIp = await dnsResolver.resolveIPv4(host);
	const headers = filterHeaders(req.headers, bodyBuffer ? ["content-length"] : []);
	headers.host = host;
	if (bodyBuffer) {
		headers["content-length"] = String(bodyBuffer.length);
	}

	return new Promise((resolve, reject) => {
		const upstreamReq = https.request(
			{
				host: targetIp,
				port: 443,
				servername: host,
				method: req.method,
				path: req.url,
				headers,
				timeout: timeoutMs,
			},
			upstreamRes => {
				const resHeaders = filterHeaders(upstreamRes.headers);
				res.writeHead(upstreamRes.statusCode || 502, resHeaders);
				upstreamRes.pipe(res);
				upstreamRes.on("end", resolve);
				upstreamRes.on("error", err => {
					if (!res.writableEnded) res.destroy(err);
					reject(err);
				});
			},
		);

		upstreamReq.on("timeout", () => {
			upstreamReq.destroy(new Error(`透传上游 ${host} 超时`));
		});

		upstreamReq.on("error", err => {
			logger?.warn(`透传 ${host}${req.url} 失败：${err?.message ?? err}`);
			if (!res.headersSent) {
				res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
				res.end(JSON.stringify({ error: "bad_gateway", message: `透传上游 ${host} 失败` }));
			} else if (!res.writableEnded) {
				res.end();
			}
			resolve();
		});

		if (bodyBuffer !== undefined) {
			upstreamReq.end(bodyBuffer);
		} else {
			req.pipe(upstreamReq);
		}
	});
}
