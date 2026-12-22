import { USER_AGENT } from "./protocol/constants.mjs";

const TTL_MS = 5 * 60 * 1000;
const SYMBOLS = { CNY: "¥", USD: "$" };
const SEPARATOR = " · ";

function money(currency, value) {
	const amount = Number(value);
	if (!Number.isFinite(amount)) return "";
	const symbol = SYMBOLS[currency];
	return symbol ? `${symbol}${amount.toFixed(2)}` : `${amount.toFixed(2)} ${currency}`;
}

/**
 * 从千问 OAuth JWT（Authorization: Bearer <jwt>）提取 sub 账号 ID。
 * @param {Record<string, string | string[] | undefined>} headers
 * @returns {string}
 */
export function extractAccountSub(headers) {
	try {
		const rawAuth = headers?.authorization ?? headers?.Authorization ?? "";
		const token = String(Array.isArray(rawAuth) ? rawAuth[0] : rawAuth).split(/\s+/).pop() ?? "";
		const payloadB64 = token.split(".")[1];
		if (!payloadB64) return "";
		const normalized = payloadB64.replace(/-/g, "+").replace(/_/g, "/");
		const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
		const parsed = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
		return parsed?.sub ? String(parsed.sub) : "";
	} catch {
		return "";
	}
}

export function renderAccountName(template, values) {
	return String(template || "{model} · {balance}")
		.split(SEPARATOR)
		.map(segment => {
			let empty = false;
			const text = segment.replace(/\{(\w+)\}/g, (_, name) => {
				const value = values[name] ?? "";
				if (!value) empty = true;
				return value;
			});
			return empty ? "" : text.trim();
		})
		.filter(Boolean)
		.join(SEPARATOR);
}

export class BalanceClient {
	constructor({ llmCfg, logger }) {
		this.llmCfg = llmCfg;
		this.logger = logger;
		this.cache = null; // { t: number, text: string }
	}

	async getBalance({ force = false, timeoutMs = 5000 } = {}) {
		if (this.llmCfg.provider !== "deepseek" || !this.llmCfg.apiKey) return undefined;
		if (this.cache && !force && Date.now() - this.cache.t < TTL_MS) {
			return this.cache.text;
		}
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			const res = await fetch("https://api.deepseek.com/user/balance", {
				method: "GET",
				headers: {
					Authorization: `Bearer ${this.llmCfg.apiKey}`,
					Accept: "application/json",
					"User-Agent": USER_AGENT,
				},
				signal: controller.signal,
			});
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const json = await res.json();
			const text = (json.balance_infos ?? [])
				.map(info => money(info.currency, info.total_balance))
				.filter(Boolean)
				.join(" / ");
			if (!text) throw new Error("返回中无余额信息");
			const formatted = json.is_available === false ? `${text}（余额不足）` : text;
			this.cache = { t: Date.now(), text: formatted };
			return formatted;
		} catch (err) {
			this.logger?.warn(`查询 DeepSeek 余额失败：${err?.message ?? err}`);
			return this.cache?.text;
		} finally {
			clearTimeout(timer);
		}
	}
}
