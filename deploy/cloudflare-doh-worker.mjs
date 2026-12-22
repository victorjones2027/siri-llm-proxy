/**
 * Cloudflare Worker: 私有 RFC 8484 DoH 服务（标准 443 端口 + HTTP/2 + HTTP/3 + 正式 HTTPS 证书）
 *
 * 作用：让 iPhone 无需安装任何代理 App、无需开 VPN，通过系统原生加密 DNS（.mobileconfig）
 * 将千问相关域名定向到你自己的 siri-llm-proxy 反代服务器，同时其余所有域名直走阿里公共 DoH 不影响网速。
 *
 * 需要在 Cloudflare Worker 环境变量（Variables / Secrets）中配置：
 * - TARGET_IPV4: 你的反代服务器公网 IPv4（例如 203.0.113.10）
 * - DOH_PATH:    秘密 DoH 路径（例如 /q/replace-with-random-hex，建议避免 /dns-query 以绕开部分 WAF 规则）
 */

const INTERCEPT_HOSTS = new Set([
	"prod-yabuli.qianwen.com",
	"oauth2-open.qianwen.com",
	"yabuli-sh-prod.oss-cn-shanghai.aliyuncs.com",
]);

function parseIpv4(ipStr) {
	const parts = String(ipStr || "")
		.trim()
		.split(".")
		.map(n => Number.parseInt(n, 10));
	if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) {
		return null;
	}
	return parts;
}

function decodeBase64Url(input) {
	const base64 = input.replace(/-/g, "+").replace(/_/g, "/");
	const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
	const binary = atob(padded);
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
	return out;
}

function parseDnsQuestion(packet) {
	if (!packet || packet.length < 12) return null;
	const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
	if (view.getUint16(4) < 1) return null;

	const labels = [];
	let offset = 12;
	let jumped = false;
	let endOffset = 0;
	let safety = 0;

	while (offset < packet.length && safety++ < 128) {
		const len = packet[offset];
		if (len === 0) {
			if (!jumped) endOffset = offset + 1;
			break;
		}
		if ((len & 0xc0) === 0xc0) {
			if (offset + 1 >= packet.length) return null;
			if (!jumped) endOffset = offset + 2;
			offset = ((len & 0x3f) << 8) | packet[offset + 1];
			jumped = true;
			continue;
		}
		if (offset + 1 + len > packet.length) return null;
		let label = "";
		for (let i = 0; i < len; i++) label += String.fromCharCode(packet[offset + 1 + i]);
		labels.push(label);
		offset += 1 + len;
	}
	if (endOffset === 0 || endOffset + 4 > packet.length) return null;
	return {
		id: view.getUint16(0),
		flags: view.getUint16(2),
		qname: labels.join(".").toLowerCase(),
		qtype: view.getUint16(endOffset),
		qclass: view.getUint16(endOffset + 2),
		questionEnd: endOffset + 4,
	};
}

function buildRewriteResponse(queryPacket, q, targetIpv4) {
	const questionBytes = queryPacket.subarray(12, q.questionEnd);
	const rd = q.flags & 0x0100;
	const resFlags = 0x8080 | rd;

	if (q.qtype === 1 && q.qclass === 1) {
		const out = new Uint8Array(12 + questionBytes.length + 16);
		const view = new DataView(out.buffer);
		view.setUint16(0, q.id);
		view.setUint16(2, resFlags);
		view.setUint16(4, 1);
		view.setUint16(6, 1);
		out.set(questionBytes, 12);
		const ansOffset = 12 + questionBytes.length;
		view.setUint16(ansOffset, 0xc00c);
		view.setUint16(ansOffset + 2, 1);
		view.setUint16(ansOffset + 4, 1);
		view.setUint32(ansOffset + 6, 60);
		view.setUint16(ansOffset + 10, 4);
		out.set(targetIpv4, ansOffset + 12);
		return out;
	}

	// 对 AAAA (28) 和 HTTPS (65) 返回 NODATA，防止 iOS 5G/IPv6 或 HTTPS RR 绕过 A 记录改写
	const out = new Uint8Array(12 + questionBytes.length);
	const view = new DataView(out.buffer);
	view.setUint16(0, q.id);
	view.setUint16(2, resFlags);
	view.setUint16(4, 1);
	view.setUint16(6, 0);
	out.set(questionBytes, 12);
	return out;
}

async function forwardUpstream(queryBytes) {
	const upstreams = ["https://dns.alidns.com/dns-query", "https://cloudflare-dns.com/dns-query"];
	for (const url of upstreams) {
		try {
			const res = await fetch(url, {
				method: "POST",
				headers: {
					"Content-Type": "application/dns-message",
					Accept: "application/dns-message",
				},
				body: queryBytes,
			});
			if (res.ok) return new Uint8Array(await res.arrayBuffer());
		} catch {
			// try next upstream
		}
	}
	return null;
}

export default {
	async fetch(request, env) {
		const dohPath = String(env?.DOH_PATH || "").trim();
		const targetIpv4 = parseIpv4(env?.TARGET_IPV4);
		if (!dohPath || !targetIpv4) {
			return new Response("Worker not configured", { status: 500 });
		}

		const url = new URL(request.url);
		if (url.pathname !== dohPath) {
			return new Response("Not Found", { status: 404 });
		}

		let queryBytes;
		if (request.method === "GET") {
			const dnsParam = url.searchParams.get("dns");
			if (!dnsParam) return new Response("Missing dns param", { status: 400 });
			queryBytes = decodeBase64Url(dnsParam);
		} else if (request.method === "POST") {
			queryBytes = new Uint8Array(await request.arrayBuffer());
		} else {
			return new Response("Method Not Allowed", { status: 405 });
		}

		const q = parseDnsQuestion(queryBytes);
		if (!q) return new Response("Invalid DNS query", { status: 400 });

		let respBytes;
		if (INTERCEPT_HOSTS.has(q.qname)) {
			respBytes = buildRewriteResponse(queryBytes, q, targetIpv4);
		} else {
			respBytes = await forwardUpstream(queryBytes);
			if (!respBytes) return new Response("Upstream DNS failed", { status: 502 });
		}

		return new Response(respBytes, {
			status: 200,
			headers: {
				"Content-Type": "application/dns-message",
				"Cache-Control": "no-store",
			},
		});
	},
};
