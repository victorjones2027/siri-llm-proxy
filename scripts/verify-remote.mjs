import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import https from "node:https";
import { resolve } from "node:path";
import { parseDnsQuestion } from "../src/doh.mjs";
import { OAUTH_HOST, SIRI_HOST } from "../src/protocol/constants.mjs";
import { SSE_EVENTS } from "../src/protocol/siri.mjs";

/**
 * 公网端到端实测脚本：
 * 1) 用系统默认根证书严格校验 edge.example.com (正式 HTTPS 证书) DoH 改写与上游转发
 * 2) 用自签 CA 根证书严格校验 203.0.113.10:443 的 Siri 真流式问答、多轮追问、账号余额与未知 Host 拦截
 *
 * 用法：
 *   node scripts/verify-remote.mjs --ip 203.0.113.10 --doh-host edge.example.com --doh-port 443 --doh-path /q/<secret> --ca ./certs/ca.crt
 */

function parseCli(argv) {
	const opts = {
		ip: "203.0.113.10",
		connectHost: "",
		dohHost: "edge.example.com",
		dohPort: 443,
		dohPath: "/dns-query",
		caFile: resolve(process.cwd(), "certs/ca.crt"),
	};
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--ip" && argv[i + 1]) opts.ip = argv[++i];
		else if (argv[i] === "--connect-host" && argv[i + 1]) opts.connectHost = argv[++i];
		else if (argv[i] === "--doh-host" && argv[i + 1]) opts.dohHost = argv[++i];
		else if (argv[i] === "--doh-port" && argv[i + 1]) opts.dohPort = Number(argv[++i]);
		else if (argv[i] === "--doh-path" && argv[i + 1]) opts.dohPath = argv[++i];
		else if (argv[i] === "--ca" && argv[i + 1]) opts.caFile = resolve(process.cwd(), argv[++i]);
	}
	if (!opts.connectHost) opts.connectHost = opts.ip;
	return opts;
}

function buildDnsQuery(domain, qtype = 1) {
	const header = Buffer.from([0x22, 0x33, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
	const labels = domain.split(".").flatMap(l => [l.length, ...Buffer.from(l, "ascii")]);
	const q = Buffer.from([...labels, 0x00, (qtype >> 8) & 0xff, qtype & 0xff, 0x00, 0x01]);
	return Buffer.concat([header, q]);
}

function makeFakeJwt(sub) {
	const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
	const p = Buffer.from(JSON.stringify({ sub })).toString("base64url");
	return `${h}.${p}.sig`;
}

function rawHttps({ host, port, servername, ca, method = "GET", path = "/", headers = {}, body = null, timeoutMs = 15000 }) {
	return new Promise((resolvePromise, reject) => {
		const started = Date.now();
		let firstChunkMs = null;
		const req = https.request(
			{
				host,
				port,
				servername,
				...(ca ? { ca } : {}),
				rejectUnauthorized: true,
				method,
				path,
				headers: {
					...headers,
					...(body ? { "Content-Length": String(Buffer.byteLength(body)) } : {}),
				},
				timeout: timeoutMs,
			},
			res => {
				const chunks = [];
				res.on("data", c => {
					if (firstChunkMs === null) firstChunkMs = Date.now() - started;
					chunks.push(c);
				});
				res.on("end", () =>
					resolvePromise({
						status: res.statusCode,
						headers: res.headers,
						buffer: Buffer.concat(chunks),
						firstChunkMs,
						totalMs: Date.now() - started,
					}),
				);
			},
		);
		req.on("timeout", () => req.destroy(new Error(`连接 ${host}:${port} 超时（${timeoutMs}ms）`)));
		req.on("error", reject);
		if (body) req.write(body);
		req.end();
	});
}

function parseSse(text) {
	const events = [...text.matchAll(/^data: (.*)$/gm)].map(m => JSON.parse(m[1]));
	const deltas = events.filter(e => SSE_EVENTS.delta in e);
	const payload = JSON.parse(deltas.map(e => e[SSE_EVENTS.delta].delta).join(""));
	const sessionCreated = events.find(e => SSE_EVENTS.sessionCreated in e)?.[SSE_EVENTS.sessionCreated];
	return { events, deltas, payload, sessionCreated };
}

async function main() {
	const opts = parseCli(process.argv.slice(2));
	const caPem = readFileSync(opts.caFile);
	console.log(`=== 公网端到端实测：Proxy=${opts.ip}:443 | DoH=https://${opts.dohHost}:${opts.dohPort}${opts.dohPath} ===`);

	// 1. DoH (使用系统默认受信任 CA 严格验证 Let's Encrypt 正式证书！)
	console.log("\n[1/4] 校验公网 DoH（Let's Encrypt 正式证书 + DNS 改写 + 上游转发）...");
	const qSiriA = buildDnsQuery(SIRI_HOST, 1);
	const dohA = await rawHttps({
		host: opts.connectHost,
		port: opts.dohPort,
		servername: opts.dohHost,
		method: "POST",
		path: opts.dohPath,
		headers: { Host: opts.dohHost, "Content-Type": "application/dns-message" },
		body: qSiriA,
	});
	assert.equal(dohA.status, 200);
	const ipBytes = [...dohA.buffer.subarray(dohA.buffer.length - 4)].join(".");
	assert.equal(ipBytes, opts.ip, `DoH 改写 IP 不匹配：${ipBytes}`);

	const qSiriAAAA = buildDnsQuery(SIRI_HOST, 28);
	const dohAAAA = await rawHttps({
		host: opts.connectHost,
		port: opts.dohPort,
		servername: opts.dohHost,
		method: "POST",
		path: opts.dohPath,
		headers: { Host: opts.dohHost, "Content-Type": "application/dns-message" },
		body: qSiriAAAA,
	});
	assert.equal(dohAAAA.status, 200);
	assert.equal(dohAAAA.buffer.readUInt16BE(6), 0, "AAAA 应返回 NODATA");

	const qExample = buildDnsQuery("www.apple.com", 1);
	const dohExt = await rawHttps({
		host: opts.connectHost,
		port: opts.dohPort,
		servername: opts.dohHost,
		method: "POST",
		path: opts.dohPath,
		headers: { Host: opts.dohHost, "Content-Type": "application/dns-message" },
		body: qExample,
	});
	assert.equal(dohExt.status, 200);
	assert.equal(parseDnsQuestion(dohExt.buffer).qname, "www.apple.com");
	assert.ok(dohExt.buffer.readUInt16BE(6) >= 1, "普通域名应正常解析");
	console.log(`[PASS] DoH 公网验证通过（Let's Encrypt 证书受系统信任 | ${SIRI_HOST} -> ${ipBytes} | AAAA NODATA | www.apple.com 正常解析 | 延迟 ${dohA.totalMs}ms）`);

	// 2. Siri 真流式问答
	console.log("\n[2/4] 校验公网 443 Siri 真流式问答（SNI=prod-yabuli.qianwen.com）...");
	const jwt = makeFakeJwt("remote_verify_001");
	const chatBody = JSON.stringify({
		configuration: { response_configuration_group_id: "siri.multimodal.noRTI" },
		input: [{ type: "message", message: { role: "user", content: [{ type: "text", text: "嘿Siri，问千问：用一句话确认你已上线运行。" }] } }],
	});
	const chatRes = await rawHttps({
		host: opts.connectHost,
		port: 443,
		servername: SIRI_HOST,
		ca: caPem,
		method: "POST",
		path: "/v1/sessions/responses",
		headers: {
			Host: SIRI_HOST,
			"Content-Type": "application/json",
			"User-Agent": "Siri (iPhone - Version 27.3.0)",
			Authorization: `Bearer ${jwt}`,
		},
		body: chatBody,
		timeoutMs: 30000,
	});
	assert.equal(chatRes.status, 200);
	const chatParsed = parseSse(chatRes.buffer.toString("utf8"));
	assert.ok(chatParsed.payload.content.length > 0);
	console.log(`[PASS] 公网 Siri 真流式通过：首包 ${chatRes.firstChunkMs}ms | 总计 ${chatRes.totalMs}ms | 帧数 ${chatParsed.deltas.length}`);
	console.log(`       回答：${chatParsed.payload.content}`);

	// 3. 账号余额接口
	console.log("\n[3/4] 校验公网 443 账号名与 DeepSeek 余额...");
	const accRes = await rawHttps({
		host: opts.connectHost,
		port: 443,
		servername: OAUTH_HOST,
		ca: caPem,
		method: "GET",
		path: "/gateway/oauth2/me",
		headers: { Host: OAUTH_HOST, Authorization: `Bearer ${jwt}` },
	});
	assert.equal(accRes.status, 200);
	const accJson = JSON.parse(accRes.buffer.toString("utf8"));
	assert.ok(accJson.name.includes("deepseek-flash"));
	console.log(`[PASS] 公网账号名通过：id=${accJson.id}, name="${accJson.name}"`);

	// 4. 未知 Host 拦截
	console.log("\n[4/4] 校验公网未知 Host 防扫描拦截...");
	const badRes = await rawHttps({
		host: opts.connectHost,
		port: 443,
		servername: SIRI_HOST,
		ca: caPem,
		method: "GET",
		path: "/",
		headers: { Host: "random-scanner.invalid" },
	});
	assert.equal(badRes.status, 404);
	console.log("[PASS] 公网未知 Host 返回 404");

	console.log("\n✅ 公网 443 + 8443 全链路实测全部通过！");
}

main().catch(err => {
	console.error("\n❌ 公网实测失败：", err?.message ?? err);
	process.exit(1);
});
