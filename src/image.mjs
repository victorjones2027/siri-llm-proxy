import { randomBytes } from "node:crypto";
import { SIRI_HOST, USER_AGENT } from "./protocol/constants.mjs";
import { UpstreamError, errorMessage } from "./llm.mjs";

export const IMAGE_PATH_PREFIX = "/yabuli/image-generation/prod/final/siri-llm/";

/**
 * 提供给对话模型的画图/改图工具定义：同时支持文生图与针对相册照片的改图/修图。
 */
export const IMAGE_TOOL = {
	name: "generate_image",
	description:
		"根据用户要求生成一张新图片，或者基于用户发送的照片进行修图、改图、换背景、加元素、风格转换。只在用户明确要求画图、生成图片、修图、改图或换一张图时调用。",
	parameters: {
		type: "object",
		properties: {
			prompt: {
				type: "string",
				description: "给绘图/改图模型的详细英文指令：若是画图请描述主体、风格、构图、光线；若是改图请明确说明要保留原图哪些部分以及具体修改什么。",
			},
			caption: {
				type: "string",
				description: "用用户的语言写一两句话，简洁说明画了或修改了什么。",
			},
			use_source_image: {
				type: "boolean",
				description: "当用户要求修改、编辑、重绘他们提供的照片时设为 true；纯文生图设为 false。",
			},
		},
		required: ["prompt", "caption"],
	},
};

/**
 * 解析 PNG / JPEG / WebP 图片字节的 MIME、扩展名与宽高。
 * @param {Buffer} buf
 */
export function inspectImageBytes(buf) {
	if (!Buffer.isBuffer(buf) || buf.length < 16) {
		return { known: false, mime: "", ext: "", width: 0, height: 0 };
	}
	// PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR width/height at offset 16..24
	if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf.length >= 24) {
		return {
			known: true,
			mime: "image/png",
			ext: "png",
			width: buf.readUInt32BE(16),
			height: buf.readUInt32BE(20),
		};
	}
	// JPEG: FF D8
	if (buf[0] === 0xff && buf[1] === 0xd8) {
		let offset = 2;
		while (offset + 8 < buf.length) {
			if (buf[offset] !== 0xff) {
				offset += 1;
				continue;
			}
			const marker = buf[offset + 1];
			if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
				offset += 2;
				continue;
			}
			const segLen = buf.readUInt16BE(offset + 2);
			if (
				(marker >= 0xc0 && marker <= 0xc3) ||
				(marker >= 0xc5 && marker <= 0xc7) ||
				(marker >= 0xc9 && marker <= 0xcb) ||
				(marker >= 0xcd && marker <= 0xcf)
			) {
				if (offset + 9 < buf.length) {
					return {
						known: true,
						mime: "image/jpeg",
						ext: "jpg",
						height: buf.readUInt16BE(offset + 5),
						width: buf.readUInt16BE(offset + 7),
					};
				}
			}
			if (segLen < 2) break;
			offset += 2 + segLen;
		}
		return { known: true, mime: "image/jpeg", ext: "jpg", width: 1024, height: 1024 };
	}
	// WebP: RIFF....WEBP
	if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP" && buf.length >= 30) {
		const chunkType = buf.subarray(12, 16).toString("ascii");
		let width = 1024;
		let height = 1024;
		if (chunkType === "VP8X") {
			width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
			height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
		} else if (chunkType === "VP8 " && buf.length >= 30) {
			width = buf.readUInt16LE(26) & 0x3fff;
			height = buf.readUInt16LE(28) & 0x3fff;
		} else if (chunkType === "VP8L" && buf.length >= 25) {
			const bits = buf.readUInt32LE(21);
			width = (bits & 0x3fff) + 1;
			height = ((bits >> 14) & 0x3fff) + 1;
		}
		return { known: true, mime: "image/webp", ext: "webp", width, height };
	}
	return { known: false, mime: "", ext: "", width: 0, height: 0 };
}

/**
 * 内存图片托管库：用于把生成的图片通过 yabuli-sh-prod.oss-cn-shanghai.aliyuncs.com 返回给 iPhone Siri。
 */
export class ImageStore {
	constructor({ maxItems = 24, ttlMs = 30 * 60 * 1000 } = {}) {
		this.maxItems = maxItems;
		this.ttlMs = ttlMs;
		/** @type {Map<string, { mime: string, bytes: Buffer, width: number, height: number, createdAt: number }>} */
		this.items = new Map();
	}

	publish(bytes) {
		const info = inspectImageBytes(bytes);
		if (!info.known) throw new UpstreamError("模型返回的图片格式不支持（仅支持 PNG/JPEG/WebP）");
		const id = randomBytes(16).toString("hex");
		const filename = `${id}.${info.ext}`;
		this.items.set(filename, {
			mime: info.mime,
			bytes,
			width: info.width || 1024,
			height: info.height || 1024,
			createdAt: Date.now(),
		});
		this.prune();
		return {
			url: `https://${SIRI_HOST}${IMAGE_PATH_PREFIX}${filename}`,
			width: info.width || 1024,
			height: info.height || 1024,
			filename,
		};
	}

	get(filename) {
		this.prune();
		return this.items.get(filename) || null;
	}

	prune(now = Date.now()) {
		for (const [k, v] of this.items) {
			if (now - v.createdAt >= this.ttlMs) this.items.delete(k);
		}
		while (this.items.size > this.maxItems) {
			const oldest = this.items.keys().next().value;
			if (oldest === undefined) break;
			this.items.delete(oldest);
		}
	}
}

/**
 * 从会话历史消息里取出最新的一张用户图片（用于相册改图/修图）。
 * @param {{ role: string, parts: object[] }[]} messages
 */
export function findLatestImage(messages) {
	for (let i = messages.length - 1; i >= 0; i--) {
		const parts = messages[i]?.parts ?? [];
		for (let j = parts.length - 1; j >= 0; j--) {
			if (parts[j]?.type === "image" && parts[j]?.data) {
				return { mime: parts[j].mime || "image/jpeg", data: parts[j].data };
			}
		}
	}
	return null;
}

/**
 * 调用 Vertex AI / Gemini 原生 :generateContent 进行画图或带原图输入的相册改图。
 */
export async function generateOrEditImage({ imageCfg, prompt, sourceImage = null, getAuthToken, timeoutSec = 55 }) {
	const parts = [];
	if (sourceImage?.data) {
		parts.push({ inlineData: { mimeType: sourceImage.mime || "image/jpeg", data: sourceImage.data } });
	}
	parts.push({ text: prompt });

	const token = getAuthToken ? await getAuthToken() : imageCfg.apiKey;
	const url = `${imageCfg.baseURL.replace(/\/+$/, "")}/models/${encodeURIComponent(imageCfg.model.replace(/^models\//, ""))}:generateContent`;

	const headers = {
		"Content-Type": "application/json",
		Accept: "application/json",
		"User-Agent": USER_AGENT,
		...(token ? { Authorization: `Bearer ${token}` } : {}),
		...(imageCfg.extraHeaders ?? {}),
	};

	const res = await fetch(url, {
		method: "POST",
		headers,
		body: JSON.stringify({
			contents: [{ role: "user", parts }],
			generationConfig: { responseModalities: ["IMAGE", "TEXT"] },
		}),
		signal: AbortSignal.timeout(Math.max(15_000, timeoutSec * 1000)),
	});

	const raw = await res.text();
	if (!res.ok) {
		throw new UpstreamError(`绘图接口返回 ${res.status}：${errorMessage(raw)}`, res.status);
	}
	let json;
	try {
		json = JSON.parse(raw);
	} catch {
		throw new UpstreamError(`绘图接口返回的不是 JSON：${errorMessage(raw)}`);
	}
	if (json.error) throw new UpstreamError(`绘图上游报错：${errorMessage(raw)}`);

	const candidate = json.candidates?.[0];
	const outParts = candidate?.content?.parts ?? [];
	for (const part of outParts) {
		const blob = part.inlineData ?? part.inline_data;
		if (!part.thought && blob?.data) {
			return Buffer.from(blob.data, "base64");
		}
	}
	const blocked = json.promptFeedback?.blockReason;
	if (blocked) throw new UpstreamError(`绘图请求被安全策略拦截（${blocked}），请换一种描述再试。`);
	const said = outParts
		.filter(p => !p.thought && typeof p.text === "string")
		.map(p => p.text)
		.join(" ")
		.trim()
		.slice(0, 120);
	throw new UpstreamError(said ? `模型未输出图片，仅回复了文字：${said}` : "模型未返回图片内容。");
}
