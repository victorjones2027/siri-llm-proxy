import { extractAccountSub } from "./balance.mjs";
import { isIosFeatureUserAgent } from "./protocol/features.mjs";

export function normalizeIp(remoteAddress) {
	const raw = String(remoteAddress ?? "").trim();
	if (raw.startsWith("::ffff:")) return raw.slice(7);
	return raw;
}

export function isLoopbackIp(ip) {
	return ip === "127.0.0.1" || ip === "::1" || ip === "localhost";
}

/**
 * 简单滑动窗口速率限制器（按客户端 IP）。
 */
export class RateLimiter {
	constructor({ maxPerMinute = 30 } = {}) {
		this.maxPerMinute = maxPerMinute;
		/** @type {Map<string, number[]>} */
		this.buckets = new Map();
	}

	allow(key, now = Date.now()) {
		const windowStart = now - 60_000;
		const list = (this.buckets.get(key) ?? []).filter(ts => ts > windowStart);
		if (list.length >= this.maxPerMinute) {
			this.buckets.set(key, list);
			return false;
		}
		list.push(now);
		this.buckets.set(key, list);
		// 定期防止 Map 无界增长
		if (this.buckets.size > 1024) {
			for (const [k, v] of this.buckets) {
				if (!v.length || v[v.length - 1] <= windowStart) this.buckets.delete(k);
			}
		}
		return true;
	}
}

/**
 * 校验公网/局域网访问权限，防止扫描滥用 API Key。
 * @param {import("node:http").IncomingMessage} req
 * @param {{ allowedSubs: Set<string>, allowedIps: Set<string>, requireIosUa: boolean }} securityCfg
 * @param {RateLimiter} limiter
 */
export function checkAccess(req, securityCfg, limiter) {
	const ip = normalizeIp(req.socket?.remoteAddress);
	if (securityCfg.allowedIps.size > 0 && !isLoopbackIp(ip) && !securityCfg.allowedIps.has(ip)) {
		return { allowed: false, status: 403, reason: `来源 IP (${ip}) 不在白名单内`, ip, sub: "" };
	}

	if (!limiter.allow(ip)) {
		return { allowed: false, status: 429, reason: `请求过于频繁（超过 ${limiter.maxPerMinute} 次/分钟）`, ip, sub: "" };
	}

	const ua = String(req.headers["user-agent"] ?? "");
	if (securityCfg.requireIosUa && !isIosFeatureUserAgent(ua)) {
		return { allowed: false, status: 403, reason: `非 iOS Siri/WritingTools/VisualIntelligence 请求来源`, ip, sub: "" };
	}

	const sub = extractAccountSub(req.headers);
	if (securityCfg.allowedSubs.size > 0) {
		if (!sub || !securityCfg.allowedSubs.has(sub)) {
			return { allowed: false, status: 403, reason: `千问账号 sub (${sub || "缺失"}) 未授权`, ip, sub };
		}
	}

	return { allowed: true, status: 200, reason: "", ip, sub };
}
