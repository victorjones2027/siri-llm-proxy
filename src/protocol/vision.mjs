/**
 * 视觉智能（iOS VisualIntelligence 相机识图）提示词与标题摘要。
 */

export const DEFAULT_VISION_PROMPT = [
	"你是 iPhone 视觉智能背后的助手。用户用相机对着某样东西拍了一张照片，通常不会再说话。",
	"先说明图里主要是什么；认得出具体的物品、商品、地点、动植物、作品，就给出名称，再补几条有用的信息，比如特点、用途、大概价格、注意事项。",
	"图里有文字就读出来；是外文的，附上中文翻译。是菜单、说明书、路牌这类，说明它在讲什么。",
	"用户接着提问时，针对照片和前面的对话回答，不要把整张图再说一遍。",
	"回答简洁，分成短段落。不要寒暄，不要说「根据图片」「从图中可以看出」这类套话，不要使用 emoji。",
	"看不清或无法确定时如实说明，不要编造。",
].join("\n");

export const noVisionText = cfg =>
	[
		"当前的模型不能识图",
		`服务商：${cfg.label} · ${cfg.model}`,
		"视觉智能需要能识图的模型，请使用 DeepSeek deepseek-flash 或其他多模态模型。",
	].join("\n");

const MARKDOWN = /[*#>`_~-]+/g;
const SENTENCE_END = /[。！？；.!?]/;

export function visionSummary(text) {
	const line =
		String(text ?? "")
			.split("\n")
			.map(item => item.replace(MARKDOWN, "").trim())
			.find(Boolean) ?? "";
	return Array.from(line.split(SENTENCE_END)[0].trim()).slice(0, 20).join("") || "视觉智能";
}
