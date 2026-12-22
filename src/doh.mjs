import dgram from "node:dgram";
import { existsSync, readFileSync } from "node:fs";
import { INTERCEPT_HOSTS } from "./protocol/constants.mjs";

const INTERCEPT_SET = new Set(INTERCEPT_HOSTS.map(h => h.toLowerCase()));

/**
 * 解析 DNS wire-format 报文里的首个 Question（QNAME / QTYPE / QCLASS 及结束偏移）。
 * @param {Buffer} packet
 */
export function parseDnsQuestion(packet) {
	if (!Buffer.isBuffer(packet) || packet.length < 12) return null;
	const qdCount = packet.readUInt16BE(4);
	if (qdCount < 1) return null;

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
		labels.push(packet.subarray(offset + 1, offset + 1 + len).toString("ascii"));
		offset += 1 + len;
	}

	if (endOffset === 0 || endOffset + 4 > packet.length) return null;
	const qtype = packet.readUInt16BE(endOffset);
	const qclass = packet.readUInt16BE(endOffset + 2);
	return {
		id: packet.readUInt16BE(0),
		flags: packet.readUInt16BE(2),
		qname: labels.join(".").toLowerCase(),
		qtype,
		qclass,
		questionEnd: endOffset + 4,
	};
}

function parseIPv4Bytes(ip) {
	const parts = String(ip ?? "").trim().split(".");
	if (parts.length !== 4) return null;
	const bytes = parts.map(p => Number.parseInt(p, 10));
	if (bytes.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
	return Buffer.from(bytes);
}

/**
 * 构造重写后的 DNS 响应包（A 记录返回 targetIp；AAAA/HTTPS 等返回 NOERROR 空应答防止绕过）。
 * @param {Buffer} queryPacket
 * @param {{ id: number, flags: number, qname: string, qtype: number, qclass: number, questionEnd: number }} question
 * @param {{ ipv4: string, ttl?: number }} options
 */
export function buildRewrittenDnsResponse(queryPacket, question, { ipv4, ttl = 60 }) {
	const questionSection = queryPacket.subarray(12, question.questionEnd);
	const rd = question.flags & 0x0100;
	// QR=1(0x8000) | RD(保留) | RA=1(0x0080) | RCODE=0
	const resFlags = 0x8080 | rd;

	const header = Buffer.alloc(12);
	header.writeUInt16BE(question.id, 0);
	header.writeUInt16BE(resFlags, 2);
	header.writeUInt16BE(1, 4); // QDCOUNT = 1

	// A 记录（TYPE=1, CLASS=1）返回目标 IPv4
	if (question.qtype === 1 && question.qclass === 1) {
		const ipBytes = parseIPv4Bytes(ipv4);
		if (ipBytes) {
			header.writeUInt16BE(1, 6); // ANCOUNT = 1
			const answer = Buffer.alloc(16);
			answer.writeUInt16BE(0xc00c, 0); // 指针指向 offset 12 的 QNAME
			answer.writeUInt16BE(1, 2); // TYPE = A
			answer.writeUInt16BE(1, 4); // CLASS = IN
			answer.writeUInt32BE(ttl, 6); // TTL
			answer.writeUInt16BE(4, 10); // RDLENGTH = 4
			ipBytes.copy(answer, 12);
			return Buffer.concat([header, questionSection, answer]);
		}
	}

	// AAAA (28) / HTTPS (65) / 其他类型返回 NOERROR + ANCOUNT=0 (NODATA)，阻止 iPhone 通过 IPv6 或 HTTPS RR 绕过反代
	header.writeUInt16BE(0, 6);
	return Buffer.concat([header, questionSection]);
}

/**
 * 将未拦截的 DNS 查询通过 UDP 转发至上游公共 DNS。
 */
function forwardDnsUdp(queryPacket, servers, timeoutMs = 3000) {
	return new Promise((resolve, reject) => {
		let idx = 0;
		const tryNext = lastErr => {
			if (idx >= servers.length) {
				reject(lastErr ?? new Error("所有上游 DNS 均无响应"));
				return;
			}
			const server = servers[idx++];
			const sock = dgram.createSocket("udp4");
			let settled = false;
			const finish = (err, data) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				try {
					sock.close();
				} catch {
					// ignore
				}
				if (err) tryNext(err);
				else resolve(data);
			};
			const timer = setTimeout(() => finish(new Error(`上游 DNS ${server} 超时`)), timeoutMs);
			sock.once("error", err => finish(err));
			sock.once("message", msg => finish(null, msg));
			sock.send(queryPacket, 53, server, err => {
				if (err) finish(err);
			});
		};
		tryNext();
	});
}

function decodeBase64Url(input) {
	const normalized = String(input ?? "").replace(/-/g, "+").replace(/_/g, "/");
	const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
	return Buffer.from(padded, "base64");
}

/**
 * 创建 RFC 8484 DoH 请求处理器，可挂载到独立 HTTPS 服务器或反向代理（如 Nginx/Caddy）后端。
 */
export function createDohHandler({
	secretPath = "/dns-query",
	rewriteIp = "",
	upstreamDns = ["223.5.5.5", "119.29.29.29"],
	interceptHosts = INTERCEPT_SET,
	profileDownload = null,
	logger,
}) {
	const normalizedPath = secretPath.startsWith("/") ? secretPath : `/${secretPath}`;
	const hosts = new Set([...interceptHosts].map(h => h.toLowerCase()));
	const normalizedProfilePath = profileDownload?.path
		? profileDownload.path.startsWith("/")
			? profileDownload.path
			: `/${profileDownload.path}`
		: "";

	const seenClients = new Set();
	let totalQueries = 0;

	return async function handleDoh(req, res) {
		const urlObj = new URL(req.url || "/", "https://localhost");

		// 临时带过期时间的 iOS Safari 描述文件直链下载
		if (
			normalizedProfilePath &&
			req.method === "GET" &&
			urlObj.pathname === normalizedProfilePath &&
			profileDownload?.file &&
			existsSync(profileDownload.file) &&
			(!profileDownload.expiresAt || Date.now() < profileDownload.expiresAt)
		) {
			const buf = readFileSync(profileDownload.file);
			logger?.info(`已向 Safari 下发临时 iOS 描述文件 (${buf.length} 字节)`);
			res.writeHead(200, {
				"Content-Type": "application/x-apple-aspen-config",
				"Content-Disposition": 'attachment; filename="siri-llm-proxy.mobileconfig"',
				"Content-Length": String(buf.length),
				"Cache-Control": "no-store",
			});
			res.end(buf);
			return;
		}

		if (urlObj.pathname !== normalizedPath) {
			res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Not Found");
			return;
		}

		const clientIp = String(req.socket?.remoteAddress || "").replace(/^::ffff:/, "");
		totalQueries += 1;
		if (clientIp && !seenClients.has(clientIp)) {
			seenClients.add(clientIp);
			logger?.info(`DoH 首次收到客户端请求 ip=${clientIp} httpVersion=${req.httpVersion} method=${req.method}`);
		}

		let queryPacket;
		if (req.method === "GET") {
			const dnsParam = urlObj.searchParams.get("dns");
			if (!dnsParam) {
				res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
				res.end("Missing dns query parameter");
				return;
			}
			queryPacket = decodeBase64Url(dnsParam);
		} else if (req.method === "POST") {
			const chunks = [];
			let size = 0;
			for await (const chunk of req) {
				size += chunk.length;
				if (size > 4096) {
					res.writeHead(413, { "Content-Type": "text/plain; charset=utf-8" });
					res.end("DNS message too large");
					return;
				}
				chunks.push(chunk);
			}
			queryPacket = Buffer.concat(chunks);
		} else {
			res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Method Not Allowed");
			return;
		}

		const question = parseDnsQuestion(queryPacket);
		if (!question) {
			res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Invalid DNS wire message");
			return;
		}

		let responsePacket;
		if (rewriteIp && hosts.has(question.qname)) {
			responsePacket = buildRewrittenDnsResponse(queryPacket, question, { ipv4: rewriteIp, ttl: 60 });
			logger?.info(`DoH 改写 ${question.qname} (type=${question.qtype}) -> ${question.qtype === 1 ? rewriteIp : "NODATA"} [ip=${clientIp} h${req.httpVersion}]`);
		} else {
			try {
				responsePacket = await forwardDnsUdp(queryPacket, upstreamDns);
			} catch (err) {
				logger?.warn(`DoH 转发失败 ${question.qname}: ${err?.message ?? err}`);
				res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
				res.end("Bad Gateway");
				return;
			}
		}

		res.writeHead(200, {
			"Content-Type": "application/dns-message",
			"Content-Length": String(responsePacket.length),
			"Cache-Control": "no-store",
		});
		res.end(responsePacket);
	};
}
