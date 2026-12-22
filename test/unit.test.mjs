import assert from "node:assert/strict";
import test from "node:test";
import { extractAccountSub, renderAccountName } from "../src/balance.mjs";
import { buildRewrittenDnsResponse, parseDnsQuestion } from "../src/doh.mjs";
import { buildGeminiRequest, createThinkStripper, stripThinking } from "../src/llm.mjs";
import { splitCompose } from "../src/protocol/compose.mjs";
import { identifyFeature } from "../src/protocol/features.mjs";
import { cleanSpeech, createSiriResponse, detectRequest, parseSiriRequest, sessionIdOf } from "../src/protocol/siri.mjs";
import { visionSummary } from "../src/protocol/vision.mjs";
import { RateLimiter } from "../src/security.mjs";
import { SessionStore } from "../src/session.mjs";

test("cleanSpeech 去除嘿Siri与问千问唤起词", () => {
	assert.equal(cleanSpeech("嘿Siri，帮我问千问今天天气怎么样"), "今天天气怎么样");
	assert.equal(cleanSpeech("Hey Siri 让通义千问写一首诗"), "写一首诗");
	assert.equal(cleanSpeech("千问是什么模型"), "千问是什么模型");
});

test("identifyFeature 区分视觉智能、写作工具、Siri对话", () => {
	assert.equal(identifyFeature("VisualIntelligence (iPhone - Version 27.3.0)", {}), "vision");
	assert.equal(identifyFeature("WritingTools (iPhone - Version 27.3.0)", {}), "compose");
	assert.equal(identifyFeature("Siri (iPhone - Version 27.3.0)", {}), "chat");
	assert.equal(identifyFeature("", { configuration: { response_configuration_group_id: "siri.visualIntelligence.camera" } }), "vision");
	assert.equal(identifyFeature("", { configuration: { response_configuration_group_id: "compose_none" } }), "compose");
});

test("detectRequest 与 parseSiriRequest 正常解析并解包旧回复", () => {
	const body = {
		response_format: { json_schema: { content_property: "body" } },
		input: [
			{ type: "message", message: { role: "user", content: [{ type: "text", text: "写一封请假条" }] } },
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: '{"body":"老板好，明天请假一天。","refinements":["更正式","更简短","更口语"]}' }] } },
			{ type: "message", message: { role: "user", content: [{ type: "text", text: "改成更正式的语气" }] } },
		],
	};
	assert.deepEqual(detectRequest(body), { mode: "compose", contentKey: "body" });
	const msgs = parseSiriRequest(body, { clean: false });
	assert.equal(msgs.length, 3);
	assert.equal(msgs[1].parts[0].text, "老板好，明天请假一天。");
});

test("splitCompose 正确拆分正文与 3 条修改建议", () => {
	const raw = "这是一段正文。\n第二行。\n@@@\n1. 改成更简短\n- 「换成正式语气」\n更生动一些";
	const { body, refinements } = splitCompose(raw);
	assert.equal(body, "这是一段正文。\n第二行。");
	assert.deepEqual(refinements, ["改成更简短", "换成正式语气", "更生动一些"]);
});

test("createSiriResponse 真流式分片拼接出合法 JSON 且追问不重发 session.created", () => {
	const siri = createSiriResponse({
		continueUrl: "https://chat.deepseek.com",
		summary: "你好",
		session: { id: "sess_test_1", resumed: true },
		now: () => 1700000000,
		uuid: () => "11111111-1111-4111-8111-111111111111",
	});
	const sse = siri.start() + siri.delta("你好，") + siri.delta('世界 "测试"\n第二行') + siri.finish({ summary: "最终标题" });
	assert.ok(!sse.includes("event: session.created"));
	const events = [...sse.matchAll(/^data: (.*)$/gm)].map(m => JSON.parse(m[1]));
	const deltaKey = "session.response.choices[].items[].message.content[].text.value.delta";
	const joined = events
		.filter(e => deltaKey in e)
		.map(e => e[deltaKey].delta)
		.join("");
	const parsed = JSON.parse(joined);
	assert.equal(parsed.content, '你好，世界 "测试"\n第二行');
	assert.equal(parsed.summary, "最终标题");
	assert.deepEqual(parsed.suggestions, ["", "", ""]);
});

test("createThinkStripper 实时剥离开头 <think> 块", () => {
	const chunks = [];
	const s = createThinkStripper(c => chunks.push(c));
	s.push("<thi");
	s.push("nk>内心独白");
	s.push("</think>\n正式回答");
	s.push("继续输出");
	s.flush();
	assert.equal(chunks.join(""), "正式回答继续输出");
	assert.equal(stripThinking("<think>abc</think>你好"), "你好");
});

test("SessionStore 多轮记忆、图片配额与过期回收", () => {
	const store = new SessionStore({ keepMs: 1000, keepPhotoChars: 10 });
	store.remember("s1", [{ role: "user", parts: [{ type: "image", mime: "image/png", data: "123456" }] }], 100);
	assert.equal(store.recall("s1", 200)[0].parts[0].type, "image");
	// 再写入一张占满配额的图片，旧会话图片被替换为占位文本
	store.remember("s2", [{ role: "user", parts: [{ type: "image", mime: "image/png", data: "abcdefgh" }] }], 250);
	assert.equal(store.recall("s1", 300)[0].parts[0].type, "text");
	assert.equal(store.recall("s1", 1200).length, 0);
});

test("extractAccountSub & renderAccountName 解析 JWT sub 与模板", () => {
	const payload = Buffer.from(JSON.stringify({ sub: "user_9527" })).toString("base64url");
	assert.equal(extractAccountSub({ authorization: `Bearer aaa.${payload}.bbb` }), "user_9527");
	assert.equal(renderAccountName("{model} · {balance}", { model: "deepseek-flash", balance: "¥42.50" }), "deepseek-flash · ¥42.50");
	assert.equal(renderAccountName("{model} · {balance}", { model: "deepseek-flash", balance: "" }), "deepseek-flash");
});

test("DoH DNS wire-format 解析与 A/AAAA/HTTPS 改写", () => {
	// 构造 prod-yabuli.qianwen.com 的 A 查询包
	const buildQuery = (domain, qtype) => {
		const header = Buffer.from([0x12, 0x34, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
		const labels = domain.split(".").flatMap(l => [l.length, ...Buffer.from(l, "ascii")]);
		const q = Buffer.from([...labels, 0x00, (qtype >> 8) & 0xff, qtype & 0xff, 0x00, 0x01]);
		return Buffer.concat([header, q]);
	};

	const qA = buildQuery("prod-yabuli.qianwen.com", 1);
	const parsedA = parseDnsQuestion(qA);
	assert.equal(parsedA.qname, "prod-yabuli.qianwen.com");
	assert.equal(parsedA.qtype, 1);

	const resA = buildRewrittenDnsResponse(qA, parsedA, { ipv4: "203.0.113.10", ttl: 60 });
	assert.equal(resA.readUInt16BE(6), 1); // ANCOUNT=1
	assert.deepEqual([...resA.subarray(resA.length - 4)], [203, 0, 113, 10]);

	// AAAA 和 HTTPS (65) 必须返回 NODATA (ANCOUNT=0) 防止 iOS 绕过
	const qAAAA = buildQuery("prod-yabuli.qianwen.com", 28);
	const resAAAA = buildRewrittenDnsResponse(qAAAA, parseDnsQuestion(qAAAA), { ipv4: "203.0.113.10" });
	assert.equal(resAAAA.readUInt16BE(6), 0);

	const qHttps = buildQuery("prod-yabuli.qianwen.com", 65);
	const resHttps = buildRewrittenDnsResponse(qHttps, parseDnsQuestion(qHttps), { ipv4: "203.0.113.10" });
	assert.equal(resHttps.readUInt16BE(6), 0);
});

test("RateLimiter & sessionIdOf & visionSummary", () => {
	assert.equal(sessionIdOf("/v1/sessions/sess_abc-123/responses?foo=1"), "sess_abc-123");
	assert.equal(sessionIdOf("/v1/sessions/responses"), "");
	assert.equal(visionSummary("**一只橘猫**正在窗台晒太阳。它看起来很放松。"), "一只橘猫正在窗台晒太阳");

	const rl = new RateLimiter({ maxPerMinute: 2 });
	assert.equal(rl.allow("1.2.3.4", 1000), true);
	assert.equal(rl.allow("1.2.3.4", 2000), true);
	assert.equal(rl.allow("1.2.3.4", 3000), false);
	assert.equal(rl.allow("1.2.3.4", 62000), true);
});

test("buildGeminiRequest 正确构造原生流式 + Google Search + Function Calling 载荷", () => {
	const req = buildGeminiRequest(
		{
			baseURL: "https://gm.example.com/vertex/v1/projects/p1/locations/global/publishers/google",
			model: "google/gemini-3.5-flash-lite",
			googleSearch: true,
			extraHeaders: { "X-Relay-Secret": "sec" },
		},
		"你是助手",
		[
			{ role: "user", parts: [{ type: "text", text: "第一句" }] },
			{ role: "user", parts: [{ type: "image", mime: "image/jpeg", data: "AAAA" }] },
			{ role: "assistant", parts: [{ type: "text", text: "收到" }] },
		],
		{
			stream: true,
			authToken: "tok123",
			tools: [{ name: "generate_image", description: "画图", parameters: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] } }],
		},
	);
	assert.equal(req.url, "https://gm.example.com/vertex/v1/projects/p1/locations/global/publishers/google/models/gemini-3.5-flash-lite:streamGenerateContent?alt=sse");
	assert.equal(req.headers.Authorization, "Bearer tok123");
	assert.equal(req.headers["X-Relay-Secret"], "sec");
	const body = JSON.parse(req.body);
	assert.equal(body.contents.length, 2);
	assert.equal(body.contents[0].role, "user");
	assert.equal(body.contents[0].parts.length, 2);
	assert.equal(body.contents[1].role, "model");
	assert.deepEqual(body.tools[0], { googleSearch: {} });
	assert.equal(body.tools[1].functionDeclarations[0].name, "generate_image");
	assert.equal(body.tools[1].functionDeclarations[0].parameters.type, "OBJECT");
});
