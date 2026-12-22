import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_COMPOSE_PROMPT } from "./protocol/compose.mjs";
import { DEFAULT_VISION_PROMPT } from "./protocol/vision.mjs";

const PROMPT_BASE = [
	"你是 iPhone 上 Siri 背后的智能助手。用户用什么语言提问就用什么语言回答，直接给出结果，不要寒暄和自我介绍。",
	"回答排版简洁，不要使用 emoji。",
	"写作类请求（小说、文章、文案等）直接写出完整内容，不要先反问需求。",
];
const PROMPT_TRIGGER = "用户是对 Siri 说「问千问」「让千问……」「帮我问千问……」这类话来唤起你的。这只是唤起方式，请忽略这些说法，直接回答问题本身，不要说你没法向千问提问。";
const PROMPT_TIME = "回答日期、星期、时间、节日、农历之类的问题时，以系统提示最后给出的「当前时间」为准，那是用户手机上的时间。";
const PROMPT_DRAW =
	"用户要求画图、生成图片、换一张图，或针对发来的照片要求修图、改图、换背景、加元素、重绘时，调用 generate_image 工具。如果用户发了照片（或上文有照片）且要求修改该照片，务必把 use_source_image 设为 true。";
const PROMPT_NO_DRAW = "你不能直接画图。用户要求画图时，如实说明，并给一段可以交给绘图工具的提示词。";
const PROMPT_VIDEO = "用户要求生成视频时，说明目前无法生成视频，并给一段可以交给视频工具的提示词。";
const PROMPT_IMAGE_NOTICE = "如果用户消息里出现「[图片：…]」这样的占位说明，说明你看不到图片，请如实告诉用户，不要编造图片内容。";

export const defaultSystemPrompt = canDraw =>
	[...PROMPT_BASE, PROMPT_TRIGGER, PROMPT_TIME, canDraw ? PROMPT_DRAW : PROMPT_NO_DRAW, PROMPT_VIDEO, PROMPT_IMAGE_NOTICE].join("\n");

export const DEFAULT_SYSTEM_PROMPT = defaultSystemPrompt(false);

/**
 * 解析轻量级 .env 文件（仅补充未在 process.env 中设置的项，不覆盖系统环境变量）。
 * @param {string} filePath
 */
export function loadDotEnv(filePath = resolve(process.cwd(), ".env")) {
	if (!existsSync(filePath)) return;
	const raw = readFileSync(filePath, "utf8");
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const eq = trimmed.indexOf("=");
		if (eq <= 0) continue;
		const key = trimmed.slice(0, eq).trim();
		let value = trimmed.slice(eq + 1).trim();
		if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
			value = value.slice(1, -1);
		}
		if (!(key in process.env) || process.env[key] === "") {
			process.env[key] = value;
		}
	}
}

const boolEnv = (val, fallback) => {
	if (val === undefined || val === "") return fallback;
	return !["0", "false", "no", "off"].includes(String(val).trim().toLowerCase());
};

const intEnv = (val, fallback, { min = -Infinity, max = Infinity } = {}) => {
	const parsed = Number.parseInt(String(val ?? ""), 10);
	if (!Number.isFinite(parsed)) return fallback;
	return Math.min(max, Math.max(min, parsed));
};

const listEnv = (val, fallback = []) => {
	if (!val || !String(val).trim()) return fallback;
	return String(val)
		.split(",")
		.map(s => s.trim())
		.filter(Boolean);
};

function parseJsonObject(raw, fallback = {}) {
	if (raw === undefined || raw === null || !String(raw).trim()) return fallback;
	try {
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : fallback;
	} catch {
		return fallback;
	}
}

/**
 * 加载完整运行时配置。
 * @param {Record<string, string | undefined>} [env]
 */
export function loadConfig(env = process.env) {
	const isWin = process.platform === "win32";
	const defaultLogDir = isWin ? "F:\\logs\\siri-llm-proxy" : "/var/log/siri-llm-proxy";
	const apiKey = String(env.LLM_API_KEY || env.GEMINI_API_KEY || env.DEEPSEEK_API_KEY || "").replace(/^Bearer\s+/i, "").trim();
	const model = String(env.LLM_MODEL || "deepseek-flash").trim();
	const provider = String(env.LLM_PROVIDER || "deepseek").trim().toLowerCase();
	const defaultExtraBody = provider === "deepseek" ? { thinking: { type: "disabled" } } : {};
	const extraHeaders = parseJsonObject(env.LLM_EXTRA_HEADERS, {});
	const imageEnabled = boolEnv(env.IMAGE_ENABLED, false);
	const gcpSaFile = env.GCP_SA_FILE ? resolve(process.cwd(), String(env.GCP_SA_FILE).trim()) : "";
	const baseURL = String(env.LLM_BASE_URL || (provider === "gemini" ? "https://generativelanguage.googleapis.com/v1beta/openai" : "https://api.deepseek.com/v1"))
		.trim()
		.replace(/\/+$/, "");
	const inferredStyle = /\/publishers\/google(?:\/|$)/i.test(baseURL) || (/generativelanguage\.googleapis\.com\/v1beta(?:\/|$)/i.test(baseURL) && !/\/openai(?:\/|$)/i.test(baseURL))
		? "gemini"
		: "openai";
	const apiStyle = String(env.LLM_API_STYLE || inferredStyle).trim().toLowerCase();
	const googleSearch = boolEnv(env.LLM_GOOGLE_SEARCH, apiStyle === "gemini");

	return {
		llm: {
			provider,
			apiStyle,
			googleSearch,
			label: String(env.LLM_LABEL || (provider === "gemini" || provider === "vertex" ? "Gemini" : "DeepSeek")).trim(),
			baseURL,
			apiKey,
			gcpSaFile,
			gcpTokenUrl: String(env.GCP_TOKEN_URL || "").trim(),
			model,
			displayModel: String(env.LLM_DISPLAY_MODEL || model.replace(/^google\//, "")).trim(),
			vision: boolEnv(env.LLM_VISION, true) && !/^deepseek-v4-pro/i.test(model),
			extraBody: parseJsonObject(env.LLM_EXTRA_BODY, defaultExtraBody),
			extraHeaders,
			site: String(env.LLM_SITE || (provider === "gemini" || provider === "vertex" ? "https://gemini.google.com" : "https://chat.deepseek.com")).trim(),
			timeout: intEnv(env.LLM_TIMEOUT, 60, { min: 10, max: 110 }),
			maxTokens: intEnv(env.LLM_MAX_TOKENS, 0, { min: 0, max: 65536 }) || undefined,
			systemPrompt: String(env.SYSTEM_PROMPT || "").trim() || defaultSystemPrompt(imageEnabled),
			composePrompt: String(env.COMPOSE_PROMPT || "").trim() || DEFAULT_COMPOSE_PROMPT,
			visionPrompt: String(env.VISION_PROMPT || "").trim() || DEFAULT_VISION_PROMPT,
		},
		image: {
			enabled: imageEnabled,
			model: String(env.IMAGE_MODEL || "gemini-nano-banana-3").trim(),
			baseURL: String(env.IMAGE_BASE_URL || "").trim().replace(/\/+$/, ""),
			apiKey: String(env.IMAGE_API_KEY || apiKey).replace(/^Bearer\s+/i, "").trim(),
			extraHeaders,
		},
		features: {
			chat: boolEnv(env.ENABLE_CHAT, true),
			compose: boolEnv(env.ENABLE_COMPOSE, true),
			vision: boolEnv(env.ENABLE_VISION, true),
			account: boolEnv(env.ENABLE_ACCOUNT, true),
		},
		accountText: String(env.ACCOUNT_TEXT || "{model} · {balance}").trim(),
		server: {
			host: String(env.PROXY_HOST || "0.0.0.0").trim(),
			port: intEnv(env.PROXY_PORT, 443, { min: 1, max: 65535 }),
			certFile: resolve(process.cwd(), String(env.CERT_FILE || "./certs/server.crt").trim()),
			keyFile: resolve(process.cwd(), String(env.KEY_FILE || "./certs/server.key").trim()),
			upstreamDns: listEnv(env.UPSTREAM_DNS, ["223.5.5.5", "119.29.29.29"]),
			maxBodyBytes: intEnv(env.MAX_BODY_BYTES, 8 * 1024 * 1024, { min: 65536, max: 32 * 1024 * 1024 }),
		},
		security: {
			allowedSubs: new Set(listEnv(env.ALLOWED_QIANWEN_SUBS, [])),
			allowedIps: new Set(listEnv(env.ALLOWED_IPS, [])),
			requireIosUa: boolEnv(env.REQUIRE_IOS_UA, false),
			rateLimitRpm: intEnv(env.RATE_LIMIT_RPM, 30, { min: 1, max: 600 }),
			adminToken: String(env.ADMIN_TOKEN || "").trim(),
		},
		doh: {
			enabled: boolEnv(env.ENABLE_DOH, false),
			domain: String(env.DOH_DOMAIN || "").trim().toLowerCase(),
			host: String(env.DOH_HOST || "127.0.0.1").trim(),
			port: intEnv(env.DOH_PORT, 8053, { min: 1, max: 65535 }),
			secretPath: String(env.DOH_SECRET_PATH || "/dns-query").trim(),
			rewriteIp: String(env.DOH_REWRITE_IP || "").trim(),
			rewriteIpv6: String(env.DOH_REWRITE_IPV6 || "").trim(),
			tlsCertFile: env.DOH_CERT_FILE ? resolve(process.cwd(), String(env.DOH_CERT_FILE).trim()) : "",
			tlsKeyFile: env.DOH_KEY_FILE ? resolve(process.cwd(), String(env.DOH_KEY_FILE).trim()) : "",
			profilePath: String(env.PROFILE_DOWNLOAD_PATH || "").trim(),
			profileFile: env.PROFILE_DOWNLOAD_FILE ? resolve(process.cwd(), String(env.PROFILE_DOWNLOAD_FILE).trim()) : "",
			profileExpiresAt: intEnv(env.PROFILE_DOWNLOAD_EXPIRES_AT, 0, { min: 0 }),
		},
		logDir: String(env.LOG_DIR || defaultLogDir).trim(),
		logLevel: String(env.LOG_LEVEL || "INFO").trim().toUpperCase(),
		timeZone: String(env.TIMEZONE || "Asia/Shanghai").trim(),
	};
}

/**
 * 遮蔽密钥，只用于日志展示，绝不输出明文。
 * @param {string} key
 */
export function maskKey(key) {
	if (!key) return "(未配置)";
	return key.length > 10 ? `${key.slice(0, 4)}…${key.slice(-4)}` : "***";
}
