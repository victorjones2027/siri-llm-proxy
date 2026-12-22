/**
 * iOS 请求功能识别（Siri 对话 / 写作工具撰写 / 视觉智能识图 / 设置页账号）。
 */

export const FEATURES = [
	{
		id: "vision",
		name: "视觉智能",
		userAgent: /^VisualIntelligence\b/i,
		group: /visualintelligence/i,
	},
	{
		id: "compose",
		name: "写作工具",
		userAgent: /^WritingTools\b/i,
		group: /^compose/i,
	},
	{
		id: "chat",
		name: "Siri 对话",
		userAgent: /^Siri\b/i,
		group: /^siri\./i,
	},
];

export const FEATURE_NAMES = Object.freeze({
	chat: "Siri 对话",
	compose: "写作工具",
	vision: "视觉智能",
	account: "设置页账号名",
});

/**
 * 识别发往 prod-yabuli.qianwen.com 的具体功能类型。
 * 注意：视觉智能的 group id 也以 siri. 开头，因此排在 chat 之前。
 * @param {string} userAgent
 * @param {object} [body]
 * @returns {"chat"|"compose"|"vision"}
 */
export function identifyFeature(userAgent, body) {
	const agent = String(userAgent ?? "").trim();
	const byAgent = FEATURES.find(f => f.userAgent.test(agent));
	if (byAgent) return byAgent.id;
	const group = String(body?.configuration?.response_configuration_group_id ?? "");
	return FEATURES.find(f => f.group.test(group))?.id ?? "chat";
}

/**
 * 判断 User-Agent 是否来自 iOS 真实入口（Siri / WritingTools / VisualIntelligence / Apple CFNetwork）。
 * @param {string} userAgent
 */
export function isIosFeatureUserAgent(userAgent) {
	const agent = String(userAgent ?? "").trim();
	return /^(?:Siri|WritingTools|VisualIntelligence|siriactionsd|assistantd|CoreSiri|Accounts|Preferences|CFNetwork)\b/i.test(agent);
}
