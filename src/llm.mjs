import { USER_AGENT } from "./protocol/constants.mjs";
import { describeNow } from "./protocol/now.mjs";

export class UpstreamError extends Error {
	constructor(message, status) {
		super(message);
		this.name = "UpstreamError";
		this.status = status;
	}
}

export const imageRejected = error =>
	error instanceof UpstreamError &&
	[400, 415, 422].includes(error.status) &&
	/image|vision|multimodal|multi-modal|input_image|图/i.test(error.message);

const THINK_BLOCK = /^\s*<(think|thinking|thought|reasoning)>[\s\S]*?<\/\1>\s*/i;

export function stripThinking(text) {
	let rest = String(text ?? "");
	while (THINK_BLOCK.test(rest)) rest = rest.replace(THINK_BLOCK, "");
	return rest;
}

function openAIContent(parts) {
	if (parts.every(p => p.type === "text")) return parts.map(p => p.text).join("\n");
	return parts.map(p =>
		p.type === "text"
			? { type: "text", text: p.text }
			: { type: "image_url", image_url: { url: `data:${p.mime};base64,${p.data}` } },
	);
}

function toGeminiSchema(schema) {
	if (!schema || typeof schema !== "object") return schema;
	const out = {};
	for (const [k, v] of Object.entries(schema)) {
		if (k === "type" && typeof v === "string") {
			out.type = v.toUpperCase();
		} else if (k === "properties" && v && typeof v === "object") {
			out.properties = Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, toGeminiSchema(pv)]));
		} else if (k === "items" && v && typeof v === "object") {
			out.items = toGeminiSchema(v);
		} else {
			out[k] = v;
		}
	}
	return out;
}

function toGeminiContents(messages) {
	const contents = [];
	for (const m of messages) {
		const role = m.role === "assistant" ? "model" : "user";
		const parts = [];
		for (const p of m.parts ?? []) {
			if (p.type === "text" && p.text) {
				parts.push({ text: p.text });
			} else if (p.type === "image" && p.data) {
				parts.push({ inlineData: { mimeType: p.mime || "image/jpeg", data: p.data } });
			}
		}
		if (!parts.length) continue;
		const prev = contents[contents.length - 1];
		if (prev && prev.role === role) {
			prev.parts.push(...parts);
		} else {
			contents.push({ role, parts });
		}
	}
	return contents;
}

/**
 * 构造 Vertex AI / Gemini 原生 :streamGenerateContent 请求（支持 Google Search 实时联网搜索 + Function Calling 共存）。
 */
export function buildGeminiRequest(
	llmCfg,
	system,
	messages,
	{ stream = true, tools, authToken = llmCfg.apiKey, now = new Date(), timeZone = "Asia/Shanghai" } = {},
) {
	const fullSystem = `${system}\n\n${describeNow(now, timeZone)}`;
	const geminiTools = [];
	if (llmCfg.googleSearch) {
		geminiTools.push({ googleSearch: {} });
	}
	if (tools?.length) {
		geminiTools.push({
			functionDeclarations: tools.map(t => ({
				name: t.name,
				description: t.description,
				parameters: toGeminiSchema(t.parameters),
			})),
		});
	}

	const payload = {
		systemInstruction: { parts: [{ text: fullSystem }] },
		contents: toGeminiContents(messages),
		...(geminiTools.length ? { tools: geminiTools } : {}),
		...(llmCfg.maxTokens ? { generationConfig: { maxOutputTokens: llmCfg.maxTokens } } : {}),
		...(llmCfg.extraBody ?? {}),
	};

	const modelId = String(llmCfg.model || "")
		.trim()
		.replace(/^google\//i, "")
		.replace(/^models\//i, "");
	const base = String(llmCfg.baseURL).trim().replace(/\/+$/, "");
	const action = stream ? "streamGenerateContent?alt=sse" : "generateContent";
	const url = `${base}/models/${encodeURIComponent(modelId)}:${action}`;

	const headers = {
		"Content-Type": "application/json",
		Accept: stream ? "text/event-stream, application/json" : "application/json",
		"User-Agent": USER_AGENT,
		...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
		...(llmCfg.extraHeaders ?? {}),
	};
	return { url, headers, body: JSON.stringify(payload) };
}

export function errorMessage(body) {
	let message = String(body ?? "").trim();
	try {
		const json = JSON.parse(message);
		const err = json.error ?? json.message ?? json.detail ?? json;
		message = typeof err === "string" ? err : (err?.message ?? JSON.stringify(err));
	} catch {
		// 非 JSON 保持原文
	}
	return message.replace(/\s+/g, " ").slice(0, 200) || "（没有内容）";
}

function endpoint(baseURL, path) {
	const base = String(baseURL).trim().replace(/\/+$/, "");
	return base.endsWith(path) ? base : `${base}${path}`;
}

/**
 * 构造 OpenAI 兼容请求（默认 DeepSeek V4.1 Flash，携带 extraBody 如 thinking: { type: "disabled" }）。
 */
export function buildChatRequest(
	llmCfg,
	system,
	messages,
	{ stream = true, tools, authToken = llmCfg.apiKey, now = new Date(), timeZone = "Asia/Shanghai" } = {},
) {
	const fullSystem = `${system}\n\n${describeNow(now, timeZone)}`;
	const payload = {
		model: llmCfg.model,
		stream,
		messages: [
			{ role: "system", content: fullSystem },
			...messages.map(m => ({ role: m.role, content: openAIContent(m.parts) })),
		],
		...(llmCfg.maxTokens ? { max_tokens: llmCfg.maxTokens } : {}),
		...(tools?.length
			? {
					tools: tools.map(t => ({
						type: "function",
						function: { name: t.name, description: t.description, parameters: t.parameters },
					})),
				}
			: {}),
		...(llmCfg.extraBody ?? {}),
	};
	const headers = {
		"Content-Type": "application/json",
		Accept: stream ? "text/event-stream, application/json" : "application/json",
		"User-Agent": USER_AGENT,
		...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
		...(llmCfg.extraHeaders ?? {}),
	};
	return {
		url: endpoint(llmCfg.baseURL, "/chat/completions"),
		headers,
		body: JSON.stringify(payload),
	};
}

/**
 * 流式思考标签剥离器：
 * 如果模型输出开头出现 <think>...</think>，暂存并丢弃，正文立即透传；
 * 如果开头不是 < 字符，零延迟直接吐出每个 chunk。
 */
export function createThinkStripper(onEmit) {
	let state = "init"; // "init" | "in_think" | "pass"
	let buffer = "";
	let closingTag = "";
	const openRe = /^\s*<(think|thinking|thought|reasoning)>/i;

	return {
		push(chunk) {
			if (!chunk) return;
			if (state === "pass") {
				onEmit(chunk);
				return;
			}
			buffer += chunk;
			if (state === "init") {
				const trimmed = buffer.trimStart();
				if (!trimmed) return;
				if (!trimmed.startsWith("<")) {
					state = "pass";
					const out = buffer;
					buffer = "";
					onEmit(out);
					return;
				}
				const m = openRe.exec(buffer);
				if (m) {
					state = "in_think";
					closingTag = `</${m[1].toLowerCase()}>`;
					buffer = buffer.slice(m[0].length);
					// 立即检查关闭标签是否已经在 buffer 里
				} else if (trimmed.length > 16 || trimmed.includes(">")) {
					// 不是思考标签（例如普通文本 "<a" 或 HTML），直接放行
					state = "pass";
					const out = buffer;
					buffer = "";
					onEmit(out);
					return;
				} else {
					return;
				}
			}
			if (state === "in_think") {
				const idx = buffer.toLowerCase().indexOf(closingTag);
				if (idx >= 0) {
					const after = buffer.slice(idx + closingTag.length).trimStart();
					buffer = "";
					state = "pass";
					if (after) onEmit(after);
				}
			}
		},
		flush() {
			if (state !== "pass" && buffer) {
				const out = state === "in_think" ? "" : buffer;
				buffer = "";
				state = "pass";
				if (out) onEmit(out);
			}
		},
	};
}

const DROPPED_RE = /\bEOF\b|ECONNRESET|EPIPE|UND_ERR_SOCKET|socket|terminated|network/i;

async function fetchWithRetry(url, init, timeoutMs, logger) {
	const attempt = async ms => {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(new Error(`请求模型超时（${Math.round(ms / 1000)} 秒）`)), ms);
		try {
			return await fetch(url, { ...init, signal: controller.signal });
		} finally {
			clearTimeout(timer);
		}
	};

	const started = Date.now();
	let res;
	try {
		res = await attempt(timeoutMs);
	} catch (err) {
		const left = timeoutMs - (Date.now() - started);
		if (!DROPPED_RE.test(err?.message ?? String(err)) || left < 10_000) {
			throw new UpstreamError(`连不上模型服务：${err?.message ?? err}`);
		}
		logger?.warn("上游连接中断，立即重试一次");
		try {
			res = await attempt(left);
		} catch (retryErr) {
			throw new UpstreamError(`连不上模型服务：${retryErr?.message ?? retryErr}`);
		}
	}

	if (res.status === 503) {
		const left = timeoutMs - (Date.now() - started);
		if (left >= 10_000) {
			logger?.info("上游返回 503，1 秒后自动重试一次");
			await new Promise(r => setTimeout(r, 1000));
			try {
				res = await attempt(left - 1000);
			} catch (retryErr) {
				throw new UpstreamError(`连不上模型服务：${retryErr?.message ?? retryErr}`);
			}
		}
	}
	return res;
}

/**
 * 真流式调用模型：每收到上游 SSE delta 分片立即通过 onDelta(chunk) 推送。
 * 若上游意外返回非流式 JSON，也能平滑兼容并回调 onDelta。
 *
 * @param {object} llmCfg
 * @param {object[]} messages
 * @param {{ system: string, onDelta?: (chunk: string) => void, timeoutSec?: number, timeZone?: string, logger?: object }} options
 * @returns {Promise<{ text: string, chunks: number, firstTokenMs: number | null }>}
 */
export async function streamModel(
	llmCfg,
	messages,
	{ system, tools, getAuthToken, onDelta, timeoutSec = llmCfg.timeout, timeZone = "Asia/Shanghai", logger } = {},
) {
	const authToken = getAuthToken ? await getAuthToken() : llmCfg.apiKey;
	if (!authToken) {
		throw new UpstreamError("未配置模型 API Key 或服务账号凭据，请先在运行环境中设置。");
	}
	const isGeminiNative = llmCfg.apiStyle === "gemini";
	const req = isGeminiNative
		? buildGeminiRequest(llmCfg, system, messages, { stream: true, tools, authToken, timeZone })
		: buildChatRequest(llmCfg, system, messages, { stream: true, tools, authToken, timeZone });
	const started = Date.now();
	const timeoutMs = Math.max(10_000, timeoutSec * 1000);

	const res = await fetchWithRetry(
		req.url,
		{ method: "POST", headers: req.headers, body: req.body },
		timeoutMs,
		logger,
	);

	const contentType = res.headers.get("content-type") ?? "";
	if (!res.ok) {
		const errBody = await res.text().catch(() => "");
		throw new UpstreamError(`上游返回 ${res.status}：${errorMessage(errBody)}`, res.status);
	}

	let fullText = "";
	let chunks = 0;
	let firstTokenMs = null;
	/** @type {Map<number, { name: string, argumentsText: string }>} */
	const toolAcc = new Map();
	/** @type {{ name: string, arguments: object }[]} */
	const nativeToolCalls = [];
	/** @type {Set<string>} */
	const searchQueries = new Set();

	const parseToolCalls = () =>
		isGeminiNative
			? nativeToolCalls
			: [...toolAcc.entries()]
					.sort((a, b) => a[0] - b[0])
					.map(([, item]) => {
						let args = {};
						try {
							args = JSON.parse(item.argumentsText || "{}");
						} catch {
							args = {};
						}
						return { name: item.name, arguments: args };
					})
					.filter(t => t.name);

	const stripper = createThinkStripper(cleanChunk => {
		if (!cleanChunk) return;
		if (firstTokenMs === null) firstTokenMs = Date.now() - started;
		fullText += cleanChunk;
		chunks += 1;
		onDelta?.(cleanChunk);
	});

	const handleGeminiChunk = json => {
		if (json.error) throw new UpstreamError(`上游报错：${errorMessage(JSON.stringify(json))}`);
		const candidate = json.candidates?.[0];
		const queries = candidate?.groundingMetadata?.webSearchQueries;
		if (Array.isArray(queries)) {
			for (const q of queries) if (typeof q === "string" && q.trim()) searchQueries.add(q.trim());
		}
		const parts = candidate?.content?.parts;
		if (!Array.isArray(parts)) return;
		for (const part of parts) {
			if (part?.thought) continue;
			if (typeof part?.text === "string" && part.text) {
				stripper.push(part.text);
			}
			if (part?.functionCall?.name) {
				nativeToolCalls.push({
					name: String(part.functionCall.name),
					arguments: part.functionCall.args && typeof part.functionCall.args === "object" ? part.functionCall.args : {},
				});
			}
		}
	};

	// 兼容部分中转无视 stream: true 返回完整 JSON 的情况
	if (!contentType.toLowerCase().includes("text/event-stream")) {
		const raw = await res.text();
		let json;
		try {
			json = JSON.parse(raw);
		} catch {
			throw new UpstreamError(`上游返回的不是 JSON：${errorMessage(raw)}`);
		}
		if (isGeminiNative) {
			if (Array.isArray(json)) {
				for (const item of json) handleGeminiChunk(item);
			} else {
				handleGeminiChunk(json);
			}
			stripper.flush();
			return { text: fullText, toolCalls: parseToolCalls(), searchQueries: [...searchQueries], chunks, firstTokenMs };
		}
		if (json.error) throw new UpstreamError(`上游报错：${errorMessage(raw)}`);
		const msg = json.choices?.[0]?.message;
		const content = msg?.content;
		const text = Array.isArray(content) ? content.map(p => p.text ?? "").join("") : typeof content === "string" ? content : "";
		for (const [i, call] of (msg?.tool_calls ?? []).entries()) {
			toolAcc.set(i, { name: call.function?.name || "", argumentsText: String(call.function?.arguments || "{}") });
		}
		stripper.push(text);
		stripper.flush();
		return { text: fullText, toolCalls: parseToolCalls(), searchQueries: [], chunks, firstTokenMs };
	}

	// 解析 SSE 流（同时支持文本 delta 与 tool_calls delta）
	const reader = res.body?.getReader();
	if (!reader) throw new UpstreamError("上游流式响应体不可读");
	const decoder = new TextDecoder("utf-8");
	let pending = "";

	const processLine = line => {
		if (!line.startsWith("data:")) return;
		const data = line.slice(5).trim();
		if (!data || data === "[DONE]") return;
		let json;
		try {
			json = JSON.parse(data);
		} catch {
			return;
		}
		if (isGeminiNative) {
			handleGeminiChunk(json);
			return;
		}
		if (json.error) {
			throw new UpstreamError(`上游报错：${errorMessage(data)}`);
		}
		const choice = json.choices?.[0];
		const deltaObj = choice?.delta ?? choice?.message;
		const delta = deltaObj?.content;
		if (typeof delta === "string" && delta) {
			stripper.push(delta);
		} else if (Array.isArray(delta)) {
			const joined = delta.map(p => p?.text ?? "").join("");
			if (joined) stripper.push(joined);
		}
		if (Array.isArray(deltaObj?.tool_calls)) {
			for (const tc of deltaObj.tool_calls) {
				const idx = Number.isInteger(tc.index) ? tc.index : 0;
				const prev = toolAcc.get(idx) ?? { name: "", argumentsText: "" };
				if (tc.function?.name) prev.name += tc.function.name;
				if (typeof tc.function?.arguments === "string") prev.argumentsText += tc.function.arguments;
				toolAcc.set(idx, prev);
			}
		}
	};

	const streamDeadline = started + timeoutMs;
	try {
		while (true) {
			const remaining = streamDeadline - Date.now();
			if (remaining <= 0) throw new UpstreamError(`流式响应超时（${timeoutSec} 秒）`);
			const { value, done } = await Promise.race([
				reader.read(),
				new Promise((_, reject) => setTimeout(() => reject(new UpstreamError(`流式读取超时（${timeoutSec} 秒）`)), remaining)),
			]);
			if (done) break;
			pending += decoder.decode(value, { stream: true });
			const lines = pending.split(/\r?\n/);
			pending = lines.pop() ?? "";
			for (const line of lines) processLine(line);
		}
		pending += decoder.decode();
		if (pending.trim()) {
			for (const line of pending.split(/\r?\n/)) processLine(line);
		}
		stripper.flush();
	} finally {
		reader.releaseLock();
	}

	return { text: fullText, toolCalls: parseToolCalls(), searchQueries: [...searchQueries], chunks, firstTokenMs };
}
