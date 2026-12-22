import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { generateCerts } from "../scripts/generate-certs.mjs";
import { loadConfig, loadDotEnv } from "../src/config.mjs";
import { createDohHandler, parseDnsQuestion } from "../src/doh.mjs";
import { Logger } from "../src/logger.mjs";
import { OAUTH_HOST, SIRI_HOST } from "../src/protocol/constants.mjs";
import { SIRI_VISION_MODEL_ID, SSE_EVENTS } from "../src/protocol/siri.mjs";
import { createProxyApp } from "../src/server.mjs";

loadDotEnv();

/**
 * 纯 Node.js 生成合法的 64x64 亮红色 PNG 图片（带中心白色正方形），用于真实测试 DeepSeek 视觉识图能力。
 */
function makeRedSquarePngBase64() {
	const width = 64;
	const height = 64;
	const raw = Buffer.alloc((width * 3 + 1) * height);
	for (let y = 0; y < height; y++) {
		const rowOffset = y * (width * 3 + 1);
		raw[rowOffset] = 0; // filter none
		for (let x = 0; x < width; x++) {
			const px = rowOffset + 1 + x * 3;
			const isCenterWhite = x >= 20 && x < 44 && y >= 20 && y < 44;
			raw[px] = 255; // R
			raw[px + 1] = isCenterWhite ? 255 : 20; // G
			raw[px + 2] = isCenterWhite ? 255 : 20; // B
		}
	}
	const crcTable = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		crcTable[n] = c >>> 0;
	}
	const crc32 = buf => {
		let c = 0xffffffff;
		for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
		return (c ^ 0xffffffff) >>> 0;
	};
	const chunk = (type, data) => {
		const len = Buffer.alloc(4);
		len.writeUInt32BE(data.length, 0);
		const t = Buffer.from(type, "ascii");
		const crc = Buffer.alloc(4);
		crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
		return Buffer.concat([len, t, data, crc]);
	};
	const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 2; // RGB
	const idat = deflateSync(raw);
	const png = Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
	return png.toString("base64");
}

function makeFakeJwt(sub) {
	const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
	const p = Buffer.from(JSON.stringify({ sub })).toString("base64url");
	return `${h}.${p}.sig`;
}

function httpsRequest({ port, hostHeader, servername, ca, method = "GET", path = "/", headers = {}, body = null }) {
	return new Promise((resolvePromise, reject) => {
		const chunkTimes = [];
		const started = Date.now();
		const req = https.request(
			{
				host: "127.0.0.1",
				port,
				servername: servername ?? hostHeader,
				ca,
				rejectUnauthorized: true,
				method,
				path,
				headers: {
					Host: hostHeader,
					...headers,
					...(body ? { "Content-Length": String(Buffer.byteLength(body)) } : {}),
				},
			},
			res => {
				const chunks = [];
				res.on("data", chunk => {
					chunkTimes.push(Date.now() - started);
					chunks.push(chunk);
				});
				res.on("end", () => {
					resolvePromise({
						status: res.statusCode,
						headers: res.headers,
						body: Buffer.concat(chunks).toString("utf8"),
						chunkCount: chunks.length,
						firstChunkMs: chunkTimes[0] ?? null,
						totalMs: Date.now() - started,
					});
				});
			},
		);
		req.on("error", reject);
		if (body) req.write(body);
		req.end();
	});
}

function parseSseBody(sseText) {
	const events = [...sseText.matchAll(/^data: (.*)$/gm)].map(m => JSON.parse(m[1]));
	const deltaFrames = events.filter(e => SSE_EVENTS.delta in e);
	const assembledJsonText = deltaFrames.map(e => e[SSE_EVENTS.delta].delta).join("");
	const payload = JSON.parse(assembledJsonText);
	const sessionCreated = events.find(e => SSE_EVENTS.sessionCreated in e)?.[SSE_EVENTS.sessionCreated];
	const responseDone = events.find(e => SSE_EVENTS.responseDone in e)?.[SSE_EVENTS.responseDone];
	return { events, deltaFrames, payload, sessionCreated, responseDone };
}

function buildDnsQuery(domain, qtype = 1) {
	const header = Buffer.from([0xab, 0xcd, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
	const labels = domain.split(".").flatMap(l => [l.length, ...Buffer.from(l, "ascii")]);
	const q = Buffer.from([...labels, 0x00, (qtype >> 8) & 0xff, qtype & 0xff, 0x00, 0x01]);
	return Buffer.concat([header, q]);
}

async function main() {
	console.log("=== siri-llm-proxy 本地端到端实测开始 ===");

	const certDir = resolve(process.cwd(), "certs");
	if (!existsSync(resolve(certDir, "ca.crt")) || !existsSync(resolve(certDir, "server.crt"))) {
		generateCerts({ outDir: certDir, extraDns: [], extraIps: ["127.0.0.1"], forceCa: false, caName: "Siri LLM Proxy Root CA" });
	}
	const caPem = readFileSync(resolve(certDir, "ca.crt"));

	const config = loadConfig({
		...process.env,
		PROXY_HOST: "127.0.0.1",
		PROXY_PORT: "0",
		CERT_FILE: resolve(certDir, "server.crt"),
		KEY_FILE: resolve(certDir, "server.key"),
		LOG_LEVEL: "INFO",
	});
	assert.ok(config.llm.apiKey, "必须存在 DEEPSEEK_API_KEY 环境变量才能执行真实模型端到端测试");

	const logger = new Logger({ dir: config.logDir, level: "INFO", console: true });
	const app = createProxyApp({ config, logger });

	await new Promise(r => app.server.listen(0, "127.0.0.1", r));
	const { port } = app.server.address();
	console.log(`[E2E] 本地 HTTPS 反代已监听 https://127.0.0.1:${port}（使用自签 CA 严格校验 TLS 证书链）`);

	const jwt = makeFakeJwt("e2e_user_8888");

	try {
		// 1. 健康检查
		console.log("\n--- [1/7] 健康检查 /_health ---");
		const healthRes = await httpsRequest({ port, hostHeader: SIRI_HOST, ca: caPem, path: "/_health" });
		assert.equal(healthRes.status, 200);
		const health = JSON.parse(healthRes.body);
		assert.equal(health.status, "ok");
		assert.equal(health.model, "deepseek-flash");
		console.log(`[PASS] 健康检查通过：model=${health.model}, vision=${health.vision}, apiKey=${health.apiKey}`);

		// 2. Siri 问答（真流式 SSE）
		console.log("\n--- [2/7] Siri 问答真流式 SSE (DeepSeek V4.1 Flash) ---");
		const chatReqBody = JSON.stringify({
			configuration: { response_configuration_group_id: "siri.multimodal.noRTI" },
			input: [
				{
					type: "message",
					message: { role: "user", content: [{ type: "text", text: "嘿Siri，帮我问千问：记住我的秘密暗号是「星辰大海99」，然后简短回复确认。" }] },
				},
			],
		});
		const chatRes = await httpsRequest({
			port,
			hostHeader: SIRI_HOST,
			ca: caPem,
			method: "POST",
			path: "/v1/sessions/responses",
			headers: {
				"Content-Type": "application/json",
				"User-Agent": "Siri (iPhone - Version 27.3.0)",
				Authorization: `Bearer ${jwt}`,
			},
			body: chatReqBody,
		});
		assert.equal(chatRes.status, 200);
		assert.ok(chatRes.headers["content-type"].includes("text/event-stream"));
		const chatParsed = parseSseBody(chatRes.body);
		assert.ok(chatParsed.sessionCreated?.id?.startsWith("sess_"), "首次提问必须返回 session.created");
		assert.ok(chatParsed.deltaFrames.length >= 2, "真流式应产生多个 SSE delta 帧");
		assert.ok(chatParsed.payload.content.length > 0, "回答不能为空");
		const sessionId = chatParsed.sessionCreated.id;
		console.log(
			`[PASS] Siri 真流式问答通过：首包 ${chatRes.firstChunkMs}ms | 总计 ${chatRes.totalMs}ms | HTTP分片 ${chatRes.chunkCount} | SSE delta帧 ${chatParsed.deltaFrames.length} | session=${sessionId}`,
		);
		console.log(`       回答：${chatParsed.payload.content}`);

		// 3. Siri 多轮追问
		console.log("\n--- [3/7] Siri 多轮追问（上下文记忆验证） ---");
		const followBody = JSON.stringify({
			configuration: { response_configuration_group_id: "siri.multimodal.noRTI" },
			input: [{ type: "message", message: { role: "user", content: [{ type: "text", text: "我刚才告诉你的秘密暗号是什么？只回答暗号即可。" }] } }],
		});
		const followRes = await httpsRequest({
			port,
			hostHeader: SIRI_HOST,
			ca: caPem,
			method: "POST",
			path: `/v1/sessions/${sessionId}/responses`,
			headers: {
				"Content-Type": "application/json",
				"User-Agent": "Siri (iPhone - Version 27.3.0)",
				Authorization: `Bearer ${jwt}`,
			},
			body: followBody,
		});
		assert.equal(followRes.status, 200);
		const followParsed = parseSseBody(followRes.body);
		assert.equal(followParsed.sessionCreated, undefined, "追问不应重发 session.created");
		assert.equal(followParsed.responseDone.session_id, sessionId, "追问必须延续原 session_id");
		assert.ok(followParsed.payload.content.includes("星辰大海99"), `追问未记住暗号，实际回答：${followParsed.payload.content}`);
		console.log(`[PASS] 多轮追问通过：${followRes.totalMs}ms | 回答：${followParsed.payload.content}`);

		// 4. 写作工具（撰写）
		console.log("\n--- [4/7] 写作工具（WritingTools 撰写） ---");
		const composeBody = JSON.stringify({
			configuration: { response_configuration_group_id: "compose_none" },
			response_format: { json_schema: { content_property: "body" } },
			input: [{ type: "message", message: { role: "user", content: [{ type: "text", text: "写一条 40 字以内的简短请假微信发给主管，说明明天发烧休息一天。" }] } }],
		});
		const composeRes = await httpsRequest({
			port,
			hostHeader: SIRI_HOST,
			ca: caPem,
			method: "POST",
			path: "/v1/sessions/responses",
			headers: {
				"Content-Type": "application/json",
				"User-Agent": "WritingTools (iPhone - Version 27.3.0)",
				Authorization: `Bearer ${jwt}`,
			},
			body: composeBody,
		});
		assert.equal(composeRes.status, 200);
		const composeParsed = parseSseBody(composeRes.body);
		assert.ok(typeof composeParsed.payload.body === "string" && composeParsed.payload.body.length > 5, "写作正文不能为空");
		assert.ok(Array.isArray(composeParsed.payload.refinements) && composeParsed.payload.refinements.length === 3, "必须包含恰好 3 条修改建议");
		console.log(`[PASS] 写作工具通过：${composeRes.totalMs}ms`);
		console.log(`       正文：${composeParsed.payload.body}`);
		console.log(`       建议：${JSON.stringify(composeParsed.payload.refinements)}`);

		// 5. 视觉智能（相机识图）
		console.log("\n--- [5/7] 视觉智能（VisualIntelligence 真实图片识图） ---");
		const redPngB64 = makeRedSquarePngBase64();
		const visionBody = JSON.stringify({
			configuration: { response_configuration_group_id: "siri.visualIntelligence" },
			input: [
				{
					type: "message",
					message: {
						role: "user",
						content: [
							{ type: "image_url", image_url: { url: `data:image/png;base64,${redPngB64}` } },
							{ type: "text", text: "用一句话说出这张图的主要颜色和中心图形。" },
						],
					},
				},
			],
		});
		const visionRes = await httpsRequest({
			port,
			hostHeader: SIRI_HOST,
			ca: caPem,
			method: "POST",
			path: "/v1/sessions/responses",
			headers: {
				"Content-Type": "application/json",
				"User-Agent": "VisualIntelligence (iPhone - Version 27.3.0)",
				Authorization: `Bearer ${jwt}`,
			},
			body: visionBody,
		});
		assert.equal(visionRes.status, 200);
		const visionParsed = parseSseBody(visionRes.body);
		assert.equal(visionParsed.responseDone.model, SIRI_VISION_MODEL_ID, "视觉智能结束 model 必须为 qwenapp-apple-vqa-siri");
		assert.ok(/红|red/i.test(visionParsed.payload.content), `视觉模型应识别出红色背景，实际：${visionParsed.payload.content}`);
		console.log(`[PASS] 视觉智能真流式识图通过：首包 ${visionRes.firstChunkMs}ms | 总计 ${visionRes.totalMs}ms | summary="${visionParsed.payload.summary}"`);
		console.log(`       识图结果：${visionParsed.payload.content}`);

		// 6. 账号名显示（oauth2-open.qianwen.com/gateway/oauth2/me）
		console.log("\n--- [6/7] 设置页账号名与余额查询 ---");
		const accountRes = await httpsRequest({
			port,
			hostHeader: OAUTH_HOST,
			ca: caPem,
			method: "GET",
			path: "/gateway/oauth2/me",
			headers: { Authorization: `Bearer ${jwt}` },
		});
		assert.equal(accountRes.status, 200);
		const accountJson = JSON.parse(accountRes.body);
		assert.equal(accountJson.id, "e2e_user_8888");
		assert.ok(accountJson.name.includes("deepseek-flash"), `账号名应包含模型名，实际：${accountJson.name}`);
		console.log(`[PASS] 账号名接管通过：id=${accountJson.id}, name="${accountJson.name}"`);

		// 7. 透明透传 + 安全校验 + 自建 DoH 验证
		console.log("\n--- [7/7] 透明透传、安全防护与 DoH 改写验证 ---");
		// 7a. 未知 Host 拦截
		const badHostRes = await httpsRequest({ port, hostHeader: "evil.example.com", servername: SIRI_HOST, ca: caPem, path: "/" });
		assert.equal(badHostRes.status, 404, "未知 Host 应返回 404");
		console.log("[PASS] 未知 Host 防扫描拦截正常 (404)");

		// 7b. 未拦截路径透明透传真实千问上游（通过公共 DNS 223.5.5.5，不死循环）
		const passRes = await httpsRequest({ port, hostHeader: OAUTH_HOST, ca: caPem, method: "GET", path: "/nonexistent-passthrough-check" });
		assert.ok(passRes.status >= 200 && passRes.status < 500, `透明透传应收到千问上游真实 HTTP 状态，实际：${passRes.status}`);
		console.log(`[PASS] 透明透传真实千问上游正常（HTTP ${passRes.status}，已绕过本地 DNS）`);

		// 7c. 自建 DoH 端到端测试（拦截域名返回目标 IP，普通域名转发 223.5.5.5 返回真实 IP）
		const dohHandler = createDohHandler({
			secretPath: "/dns-query/secret-e2e",
			rewriteIp: "203.0.113.10",
			upstreamDns: ["223.5.5.5", "119.29.29.29"],
			logger,
		});
		const dohServer = http.createServer(dohHandler);
		await new Promise(r => dohServer.listen(0, "127.0.0.1", r));
		const dohPort = dohServer.address().port;
		try {
			const qIntercept = buildDnsQuery(SIRI_HOST, 1);
			const r1 = await fetch(`http://127.0.0.1:${dohPort}/dns-query/secret-e2e?dns=${qIntercept.toString("base64url")}`);
			assert.equal(r1.status, 200);
			const buf1 = Buffer.from(await r1.arrayBuffer());
			assert.deepEqual([...buf1.subarray(buf1.length - 4)], [118, 25, 173, 210]);

			const qNormal = buildDnsQuery("example.com", 1);
			const r2 = await fetch(`http://127.0.0.1:${dohPort}/dns-query/secret-e2e`, {
				method: "POST",
				headers: { "Content-Type": "application/dns-message" },
				body: qNormal,
			});
			assert.equal(r2.status, 200);
			const buf2 = Buffer.from(await r2.arrayBuffer());
			assert.equal(parseDnsQuestion(buf2).qname, "example.com");
			assert.ok(buf2.readUInt16BE(6) >= 1, "普通域名应由上游公共 DNS 正常解析出 IP");

			const rBadPath = await fetch(`http://127.0.0.1:${dohPort}/dns-query`);
			assert.equal(rBadPath.status, 404, "未带秘密路径的 DoH 探测必须返回 404");
			console.log("[PASS] 自建 DoH 改写、上游转发与秘密路径保护全部通过");
		} finally {
			dohServer.close();
		}

		console.log("\n✅ 全部 7 项本地端到端实测通过！");
	} finally {
		app.server.close();
	}
}

main().catch(err => {
	console.error("\n❌ 端到端实测失败：", err);
	process.exit(1);
});
