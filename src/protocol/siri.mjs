import { randomUUID as nodeRandomUUID } from "node:crypto";

/**
 * 千问（Yabuli）Siri 协议解析与真流式 SSE 事件生成器。
 * 改编自 githubdulong/Script (BabyBackup/siri-llm)，MIT License。
 */

export const SIRI_MODEL_ID = "qwenapp-apple-tqa";
export const SIRI_IMAGE_MODEL_ID = "zaodian";
export const SIRI_VISION_MODEL_ID = "qwenapp-apple-vqa-siri";

export const IMAGE_NOTICE = "[图片：当前模型不支持识图，看不到图片内容]";
export const IMAGE_GONE = "[图片：之前发送过一张图片，现在没有保留]";

export function detectRequest(body) {
	const key = body?.response_format?.json_schema?.content_property;
	const group = String(body?.configuration?.response_configuration_group_id ?? "");
	const compose = /^compose/i.test(group) || (typeof key === "string" && key !== "" && key !== "content");
	return {
		mode: compose ? "compose" : "chat",
		contentKey: typeof key === "string" && key ? key : compose ? "body" : "content",
	};
}

function unwrapReply(text) {
	if (!text.trimStart().startsWith("{")) return text;
	try {
		const json = JSON.parse(text);
		const ours =
			typeof json?.body === "string"
				? Array.isArray(json.refinements)
				: typeof json?.content === "string" && (Array.isArray(json.suggestions) || typeof json.summary === "string");
		return ours ? (json.body ?? json.content) : text;
	} catch {
		return text;
	}
}

const NAMES = ["通义千问", "千问", "Qwen"].join("|");
const WAKE = /^\s*(?:嘿|hey|hi)\s*siri[,，、\s]*/i;
const ROUTE_VERB = new RegExp(
	`^(?:帮我|帮忙|麻烦|请|替我|给我|你)?(?:去|来)?(?:问问|问一下|问下|问|请教|询问|告诉|让|叫|请|用|找|跟|对)\\s*(?:${NAMES})(?:大模型)?(?:一下|下|吧|呀|啊)?[,，、:：\\s]*(?:帮我|给我|替我|来|去)?\\s*`,
	"i",
);
const ROUTE_NAME = new RegExp(`^(?:${NAMES})(?:大模型)?(?:[,，、:：]\\s*|(?:帮我|帮忙|给我|替我)\\s*[,，、:：]?\\s*)`, "i");

export function cleanSpeech(text) {
	const noWake = String(text ?? "").replace(WAKE, "").trimStart();
	const route = ROUTE_VERB.exec(noWake) ?? ROUTE_NAME.exec(noWake);
	return (route ? noWake.slice(route[0].length) : noWake).trim() || noWake.trim() || String(text ?? "").trim();
}

function parseDataUrl(url) {
	const match = /^data:([^;,]+);base64,([\s\S]*)$/.exec(url);
	return match ? { type: "image", mime: match[1], data: match[2] } : null;
}

export function parseSiriRequest(body, { clean = true } = {}) {
	const messages = [];
	for (const item of Array.isArray(body?.input) ? body.input : []) {
		if (item?.type !== "message" || !item.message) continue;
		const { role, content } = item.message;
		const parts = [];
		const list = typeof content === "string" ? [{ text: content }] : Array.isArray(content) ? content : [];
		for (const part of list) {
			if (part?.type === "image_url") {
				const image = typeof part.image_url?.url === "string" ? parseDataUrl(part.image_url.url) : null;
				if (image) parts.push(image);
			} else if (typeof part?.text === "string" && part.text.trim()) {
				const value = role === "assistant" ? unwrapReply(part.text) : clean ? cleanSpeech(part.text) : part.text;
				if (value.trim()) parts.push({ type: "text", text: value });
			}
		}
		if (parts.length) messages.push({ role: role === "assistant" ? "assistant" : "user", parts });
	}
	return messages;
}

export function stripImages(messages, notice = IMAGE_NOTICE) {
	return messages.map(m => ({
		...m,
		parts: m.parts.map(p => (p.type === "image" ? { type: "text", text: notice } : p)),
	}));
}

export function sessionIdOf(url) {
	return /\/v1\/sessions\/([^/?#]+)\/responses(?:[?#]|$)/.exec(String(url ?? ""))?.[1] ?? "";
}

export function userText(messages) {
	const last = messages.findLast(m => m.role === "user");
	const spoken = last?.parts.find(p => p.type === "text" && !p.text.startsWith("[图片："))?.text ?? "";
	return (spoken && cleanSpeech(spoken)).split("\n")[0].trim();
}

export function deriveSummary(messages) {
	return Array.from(userText(messages)).slice(0, 20).join("") || "对话";
}

export function describeShape(value) {
	if (typeof value === "string") return value.length > 24 ? `${value.slice(0, 12)}…<长度 ${value.length}>` : value;
	if (Array.isArray(value)) return value.map(describeShape);
	if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, describeShape(v)]));
	return value;
}

export function splitText(text, size) {
	const chars = Array.from(text);
	const chunks = [];
	for (let i = 0; i < chars.length; i += size) chunks.push(chars.slice(i, i + size).join(""));
	return chunks;
}

export const SSE_EVENTS = Object.freeze({
	sessionCreated: "session.created",
	responseCreated: "session.response.created",
	choiceAdded: "session.response.choices[].added",
	itemAdded: "session.response.choices[].items[].added",
	contentAdded: "session.response.choices[].items[].message.content[].added",
	delta: "session.response.choices[].items[].message.content[].text.value.delta",
	valueDone: "session.response.choices[].items[].message.content[].text.value.done",
	contentDone: "session.response.choices[].items[].message.content[].done",
	itemDone: "session.response.choices[].items[].done",
	choiceCompleted: "session.response.choices[].completed",
	choiceDone: "session.response.choices[].done",
	responseDone: "session.response.done",
	imageInProgress: "session.response.choices[].items[].image_generator_call.in_progress",
	imagePrompt: "session.response.choices[].items[].image_generator_call.prompt.done",
	imageGenerating: "session.response.choices[].items[].image_generator_call.generating",
	imageAdded: "session.response.choices[].items[].image_generator_call.images[].added",
	imageCompleted: "session.response.choices[].items[].image_generator_call.completed",
});

const frame = (name, payload) => `event: ${name}\ndata: ${JSON.stringify({ [name]: payload, type: name })}\n\n`;
const escapeInner = text => JSON.stringify(text).slice(1, -1);
const textContent = value => ({ text: { annotations: [], value }, type: "text" });
const messageItem = content => ({ type: "message", message: { role: "assistant", content } });

export const newSessionId = (uuid = nodeRandomUUID) => `sess_${uuid()}`;

function envelope({ continueUrl, now, uuid, session }) {
	const sessionId = session?.id ?? newSessionId(uuid);
	const responseId = `resp_${uuid().replaceAll("-", "")}`;
	const choiceId = `choice_${uuid()}`;
	const createdAt = now();
	const created = () =>
		frame(SSE_EVENTS.sessionCreated, {
			expires_at: createdAt + 600,
			expires_after: { seconds: 600, anchor: "last_active_at" },
			last_active_at: createdAt,
			created_at: createdAt,
			id: sessionId,
			object: "session",
		});
	return {
		opening: () =>
			(session?.resumed ? "" : created()) +
			frame(SSE_EVENTS.responseCreated, {
				notices: [],
				session_id: sessionId,
				created_at: createdAt,
				model: SIRI_MODEL_ID,
				id: responseId,
				choices: [],
				object: "session.response",
			}) +
			frame(SSE_EVENTS.choiceAdded, {
				index: 0,
				choice: { output: [], id: choiceId, continue_url: continueUrl, status: "incomplete" },
			}),
		closing: (output, model) => {
			const completed = { output, moderation: [], id: choiceId, continue_url: continueUrl, status: "completed" };
			return (
				frame(SSE_EVENTS.choiceCompleted, { index: 0, choice: completed }) +
				frame(SSE_EVENTS.choiceDone, { index: 0, choice: completed }) +
				frame(SSE_EVENTS.responseDone, {
					notices: [],
					session_id: sessionId,
					created_at: now(),
					model,
					id: responseId,
					choices: [completed],
					object: "session.response",
				})
			);
		},
	};
}

/**
 * 创建流式 SSE 响应生成器：支持边收到模型 token 边吐字，也支持在 finish 时动态提供最终 summary / rest。
 */
export function createSiriResponse({
	continueUrl,
	summary = "对话",
	contentKey = "content",
	rest,
	model = SIRI_MODEL_ID,
	session,
	now = () => Math.floor(Date.now() / 1000),
	uuid = nodeRandomUUID,
}) {
	const shell = envelope({ continueUrl, now, uuid, session });
	const head = `{${JSON.stringify(contentKey)}:"`;
	let full = "";
	let started = false;
	const deltaFrame = fragment => {
		full += fragment;
		return frame(SSE_EVENTS.delta, { item_index: 0, choice_index: 0, content_index: 0, delta: fragment });
	};

	return {
		start: () =>
			shell.opening() +
			frame(SSE_EVENTS.itemAdded, { choice_index: 0, item: messageItem([]), index: 0 }) +
			frame(SSE_EVENTS.contentAdded, { item_index: 0, choice_index: 0, index: 0, content: textContent("") }),

		delta(chunk) {
			if (!chunk) return "";
			const prefix = started ? "" : head;
			started = true;
			return deltaFrame(prefix + escapeInner(chunk));
		},

		finish(overrideOptions = {}) {
			const finalSummary = overrideOptions.summary ?? summary;
			const finalRest = overrideOptions.rest ?? rest ?? `, "suggestions":["", "", ""], "summary": ${JSON.stringify(finalSummary)}`;
			const finalModel = overrideOptions.model ?? model;
			const tail = `${started ? "" : head}"${finalRest}}`;
			started = true;
			const tailFrame = deltaFrame(tail);
			return (
				tailFrame +
				frame(SSE_EVENTS.valueDone, { item_index: 0, choice_index: 0, content_index: 0, value: full }) +
				frame(SSE_EVENTS.contentDone, { item_index: 0, choice_index: 0, index: 0, content: textContent(full) }) +
				frame(SSE_EVENTS.itemDone, { choice_index: 0, item: messageItem([textContent(full)]), index: 0 }) +
				shell.closing([messageItem([textContent(full)])], finalModel)
			);
		},
	};
}

export function buildSiriBody({ text: answer, continueUrl, summary, model, session, chunkSize = 40 }) {
	const siri = createSiriResponse({ continueUrl, summary, model, session });
	return (
		siri.start() +
		splitText(answer, chunkSize)
			.map(chunk => siri.delta(chunk))
			.join("") +
		siri.finish()
	);
}

export function buildComposeBody({ text: body, refinements, continueUrl, contentKey = "body", session, chunkSize = 40 }) {
	const rest = `, "refinements":[${refinements.map(item => JSON.stringify(item)).join(", ")}]`;
	const siri = createSiriResponse({ continueUrl, contentKey, rest, session });
	return (
		siri.start() +
		splitText(body, chunkSize)
			.map(chunk => siri.delta(chunk))
			.join("") +
		siri.finish()
	);
}

/**
 * 两段式流式画图/改图生成器：
 * - begin(prompt)：立刻发出 opening + image_generator_call.in_progress / generating，防止 iOS Siri 首包超时！
 * - complete({ url, width, height, caption })：图片生成完成后立刻发出 imageAdded + message + closing。
 * - fail(text)：若生成失败，补发错误文字说明并正常收尾。
 */
export function createSiriImageStream({
	prompt,
	summary,
	continueUrl,
	session,
	now = () => Math.floor(Date.now() / 1000),
	uuid = nodeRandomUUID,
}) {
	const shell = envelope({ continueUrl, now, uuid, session });
	const call = (status, fields) => ({ type: "image_generator_call", image_generator_call: { ...fields, status } });

	return {
		begin() {
			return (
				shell.opening() +
				frame(SSE_EVENTS.itemAdded, { choice_index: 0, item: call("completed", { images: [], prompt: "" }), index: 0 }) +
				frame(SSE_EVENTS.imageInProgress, { item_index: 0, choice_index: 0, item: call("in_progress", { images: [], prompt: "" }) }) +
				frame(SSE_EVENTS.imagePrompt, { item_index: 0, choice_index: 0, prompt }) +
				frame(SSE_EVENTS.imageGenerating, { item_index: 0, choice_index: 0, item: call("generating", { images: [], prompt }) })
			);
		},
		complete({ url, width, height, caption }) {
			const finished = call("completed", { tool_name: "image_generator", images: [{ url }], prompt });
			const image = { type: "image_generator_image", image_generator_image: { width, prompt, url, height } };
			const json = JSON.stringify({ content: caption, suggestions: ["", "", ""], summary });
			const message = messageItem([image, textContent(json)]);
			return (
				frame(SSE_EVENTS.imageAdded, { item_index: 0, image: { url }, choice_index: 0, index: 0 }) +
				frame(SSE_EVENTS.imageCompleted, { item_index: 0, choice_index: 0, item: finished }) +
				frame(SSE_EVENTS.itemDone, { choice_index: 0, item: finished, index: 0 }) +
				frame(SSE_EVENTS.itemAdded, { choice_index: 0, item: messageItem([]), index: 1 }) +
				frame(SSE_EVENTS.contentAdded, { item_index: 1, choice_index: 0, index: 0, content: image }) +
				frame(SSE_EVENTS.contentDone, { item_index: 1, choice_index: 0, index: 0, content: image }) +
				frame(SSE_EVENTS.contentAdded, { item_index: 1, choice_index: 0, index: 1, content: textContent("") }) +
				frame(SSE_EVENTS.delta, { item_index: 1, choice_index: 0, content_index: 1, delta: json }) +
				frame(SSE_EVENTS.valueDone, { item_index: 1, choice_index: 0, content_index: 1, value: json }) +
				frame(SSE_EVENTS.contentDone, { item_index: 1, choice_index: 0, index: 1, content: textContent(json) }) +
				frame(SSE_EVENTS.itemDone, { choice_index: 0, item: message, index: 1 }) +
				shell.closing([finished, message], SIRI_IMAGE_MODEL_ID)
			);
		},
		fail(errText) {
			const failedCall = call("failed", { tool_name: "image_generator", images: [], prompt });
			const json = JSON.stringify({ content: errText, suggestions: ["", "", ""], summary });
			const message = messageItem([textContent(json)]);
			return (
				frame(SSE_EVENTS.itemDone, { choice_index: 0, item: failedCall, index: 0 }) +
				frame(SSE_EVENTS.itemAdded, { choice_index: 0, item: messageItem([]), index: 1 }) +
				frame(SSE_EVENTS.contentAdded, { item_index: 1, choice_index: 0, index: 0, content: textContent("") }) +
				frame(SSE_EVENTS.delta, { item_index: 1, choice_index: 0, content_index: 0, delta: json }) +
				frame(SSE_EVENTS.valueDone, { item_index: 1, choice_index: 0, content_index: 0, value: json }) +
				frame(SSE_EVENTS.contentDone, { item_index: 1, choice_index: 0, index: 0, content: textContent(json) }) +
				frame(SSE_EVENTS.itemDone, { choice_index: 0, item: message, index: 1 }) +
				shell.closing([failedCall, message], SIRI_MODEL_ID)
			);
		},
	};
}

/**
 * 生成画图/改图响应体（遵循上游千问 image_generator_call 抓包协议）。
 */
export function buildSiriImageBody({
	url,
	width,
	height,
	prompt,
	caption,
	summary,
	continueUrl,
	session,
	now = () => Math.floor(Date.now() / 1000),
	uuid = nodeRandomUUID,
}) {
	const s = createSiriImageStream({ prompt, summary, continueUrl, session, now, uuid });
	return s.begin() + s.complete({ url, width, height, caption });
}
