/**
 * 拦截与透传目标主机及路径常量（遵循上游 BabyBackup/siri-llm 千问协议研究）。
 */

export const SIRI_HOST = "prod-yabuli.qianwen.com";
export const OAUTH_HOST = "oauth2-open.qianwen.com";
export const IMAGE_HOST = "yabuli-sh-prod.oss-cn-shanghai.aliyuncs.com";

export const INTERCEPT_HOSTS = Object.freeze([SIRI_HOST, OAUTH_HOST, IMAGE_HOST]);

/** 首次提问：/v1/sessions/responses；多轮追问：/v1/sessions/<id>/responses */
export const SIRI_RESPONSE_PATH_RE = /^\/v1\/sessions\/(?:[\w-]+\/)?responses(?:\?.*)?$/;
/** iOS 设置页账号信息接口 */
export const ACCOUNT_ME_PATH_RE = /^\/gateway\/oauth2\/me(?:\?.*)?$/;

export const USER_AGENT = "SiriLLMProxy/1.0 (Node.js)";
