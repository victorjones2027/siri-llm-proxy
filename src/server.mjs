import { readFileSync } from "node:fs";
import http2 from "node:http2";
import tls from "node:tls";
import { BalanceClient, extractAccountSub, renderAccountName } from "./balance.mjs";
import { maskKey } from "./config.mjs";
import { IMAGE_PATH_PREFIX, IMAGE_TOOL, ImageStore, findLatestImage, generateOrEditImage } from "./image.mjs";
import { imageRejected, streamModel } from "./llm.mjs";
import { passthroughHttps } from "./passthrough.mjs";
import { BLANK_REFINEMENTS, composeSystem, splitCompose } from "./protocol/compose.mjs";
import { ACCOUNT_ME_PATH_RE, IMAGE_HOST, INTERCEPT_HOSTS, OAUTH_HOST, SIRI_HOST, SIRI_RESPONSE_PATH_RE } from "./protocol/constants.mjs";
import { FEATURE_NAMES, identifyFeature } from "./protocol/features.mjs";
import {
	IMAGE_GONE,
	SIRI_MODEL_ID,
	SIRI_VISION_MODEL_ID,
	buildComposeBody,
	buildSiriBody,
	createSiriImageStream,
	createSiriResponse,
	deriveSummary,
	describeShape,
	detectRequest,
	newSessionId,
	parseSiriRequest,
	sessionIdOf,
	stripImages,
	userText,
} from "./protocol/siri.mjs";
import { noVisionText, visionSummary } from "./protocol/vision.mjs";
import { RateLimiter, checkAccess, isLoopbackIp, normalizeIp } from "./security.mjs";
import { SessionStore } from "./session.mjs";
import { UpstreamDnsResolver } from "./upstream-dns.mjs";
import { VertexAuthClient } from "./vertex-auth.mjs";

const ALLOWED_HOSTS = new Set(INTERCEPT_HOSTS);
const SSE_HEADERS = {
	"Content-Type": "text/event-stream; charset=utf-8",
	"Cache-Control": "no-cache, no-transform",
	"X-Accel-Buffering": "no",
};

const ACTION_LABEL = { chat: "对话", compose: "创作", vision: "视觉" };

function parseHostHeader(req) {
	const raw = String(req.headers[":authority"] || req.headers.host || req.socket?.servername || "")
		.trim()
		.toLowerCase();
	return raw.replace(/:\d+$/, "");
}

function readBodyBuffer(req, maxBytes) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on("data", chunk => {
			size += chunk.length;
			if (size > maxBytes) {
				const err = new Error(`请求体超过上限（${maxBytes} 字节）`);
				err.code = "PAYLOAD_TOO_LARGE";
				reject(err);
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", reject);
	});
}

function formatFailureText(llmCfg, reason, hint = "") {
	return ["请求失败", `服务商：${llmCfg.label} · ${llmCfg.model}`, `原因：${reason}`, hint].filter(Boolean).join("\n");
}

function imageHint(err) {
	return imageRejected(err) ? "提示：当前模型可能不支持识图，请确认模型配置。" : "";
}

/**
 * 创建独立 HTTPS 反向代理服务实例。
 */
export function createProxyApp({ config, logger, tlsOptions, dohOption = null, streamModelImpl = streamModel }) {
	const sessions = new SessionStore();
	const imageStore = new ImageStore();
	const balanceClient = new BalanceClient({ llmCfg: config.llm, logger });
	const dnsResolver = new UpstreamDnsResolver({ servers: config.server.upstreamDns, logger });
	const rateLimiter = new RateLimiter({ maxPerMinute: config.security.rateLimitRpm });
	const vertexAuth = config.llm.gcpSaFile
		? new VertexAuthClient({
				saFile: config.llm.gcpSaFile,
				tokenUrl: config.llm.gcpTokenUrl,
				extraHeaders: config.llm.extraHeaders,
				logger,
			})
		: null;
	const getAuthToken = vertexAuth ? () => vertexAuth.getAccessToken() : undefined;

	const stats = {
		startedAt: new Date().toISOString(),
		totalRequests: 0,
		intercepted: { chat: 0, compose: 0, vision: 0, account: 0, image: 0 },
		passthrough: 0,
		blocked: 0,
		errors: 0,
	};

	function handleHealth(req, res) {
		const ip = normalizeIp(req.socket?.remoteAddress);
		const authHeader = String(req.headers["x-admin-token"] ?? "").trim();
		const tokenOk = config.security.adminToken && authHeader === config.security.adminToken;
		if (!isLoopbackIp(ip) && !tokenOk) {
			res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Not Found");
			return;
		}
		res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
		res.end(
			JSON.stringify(
				{
					status: "ok",
					model: config.llm.model,
					provider: config.llm.provider,
					vision: config.llm.vision,
					apiKey: maskKey(config.llm.apiKey),
					features: config.features,
					sessions: sessions.stats(),
					stats,
				},
				null,
				2,
			),
		);
	}

	async function handleAccountMe(req, res, access) {
		if (!config.features.account) {
			stats.passthrough += 1;
			logger.info("设置页账号名已关闭，透明透传千问");
			return passthroughHttps(req, res, { host: OAUTH_HOST, dnsResolver, logger });
		}
		stats.intercepted.account += 1;
		const sub = access.sub || extractAccountSub(req.headers) || "0";
		const balance = await balanceClient.getBalance();
		const name =
			renderAccountName(config.accountText, {
				provider: config.llm.label,
				model: config.llm.displayModel || config.llm.model,
				balance,
			}) || config.llm.label;
		logger.info(`账号信息接管成功 sub=${sub} -> "${name}"`);
		const payload = JSON.stringify({ id: sub, name });
		res.writeHead(200, {
			"Content-Type": "application/json; charset=utf-8",
			"Content-Length": String(Buffer.byteLength(payload)),
		});
		res.end(payload);
	}

	async function handleSiriResponses(req, res, access) {
		let rawBuf;
		try {
			rawBuf = await readBodyBuffer(req, config.server.maxBodyBytes);
		} catch (err) {
			if (err.code === "PAYLOAD_TOO_LARGE") {
				res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
				res.end(JSON.stringify({ error: "payload_too_large", message: err.message }));
				return;
			}
			throw err;
		}

		let bodyJson;
		try {
			bodyJson = JSON.parse(rawBuf.toString("utf8"));
		} catch {
			stats.passthrough += 1;
			logger.warn("请求体非合法 JSON，已透明透传给真实千问");
			return passthroughHttps(req, res, { host: SIRI_HOST, dnsResolver, bodyBuffer: rawBuf, logger });
		}

		logger.debug("收到 Siri/千问请求结构", describeShape(bodyJson));
		const detected = detectRequest(bodyJson);
		const feature = identifyFeature(String(req.headers["user-agent"] ?? ""), bodyJson);
		const parsedMessages = parseSiriRequest(bodyJson, { clean: feature === "chat" });
		if (!parsedMessages.length) {
			stats.passthrough += 1;
			logger.warn("请求体无有效对话消息，已透明透传给真实千问");
			return passthroughHttps(req, res, { host: SIRI_HOST, dnsResolver, bodyBuffer: rawBuf, logger });
		}

		if (!config.features[feature]) {
			stats.passthrough += 1;
			logger.info(`${FEATURE_NAMES[feature]}已在配置中关闭，透明透传千问`);
			return passthroughHttps(req, res, { host: SIRI_HOST, dnsResolver, bodyBuffer: rawBuf, logger });
		}

		// 首次看到有效千问 JWT sub 时在日志中记录，方便用户配置公网白名单
		if (access.sub && config.security.allowedSubs.size === 0) {
			logger.info(`检测到千问账号 sub=${access.sub}（可在公网部署时写入 ALLOWED_QIANWEN_SUBS 做白名单保护）`);
		}

		// 会话记忆：追问发往 /v1/sessions/<id>/responses
		const reqSessionId = sessionIdOf(req.url);
		let session;
		let fullMessages;
		if (!reqSessionId) {
			session = { id: newSessionId(), resumed: false };
			fullMessages = parsedMessages;
		} else {
			const hasAssistant = parsedMessages.some(m => m.role === "assistant");
			const history = hasAssistant ? [] : sessions.recall(reqSessionId);
			const photos = history.flatMap(m => m.parts).filter(p => p.type === "image").length;
			if (history.length) {
				logger.info(`多轮追问 session=${reqSessionId}，接回前文 ${history.length} 条，图片 ${photos} 张`);
			} else if (!hasAssistant) {
				logger.warn(`多轮追问 session=${reqSessionId} 未命中本地历史（已过期或服务重启），按单轮处理`);
			}
			session = { id: reqSessionId, resumed: true };
			fullMessages = [...history, ...parsedMessages];
		}

		stats.intercepted[feature] += 1;
		const continueUrl = config.llm.site || "https://chat.deepseek.com";
		const started = Date.now();

		// 1) 写作工具「撰写」：需用 @@@ 精准拆分正文与三条修改建议
		if (detected.mode === "compose") {
			const input = config.llm.vision ? fullMessages : stripImages(fullMessages);
			try {
				const result = await streamModelImpl(config.llm, input, {
					system: composeSystem(config.llm.composePrompt),
					getAuthToken,
					timeZone: config.timeZone,
					logger,
				});
				const { body, refinements } = splitCompose(result.text);
				const ok = Boolean(body);
				const answerText = ok ? body : formatFailureText(config.llm, "模型没有返回内容。");
				const finalRefinements = ok ? refinements : BLANK_REFINEMENTS;
				if (ok) {
					const savedTalk = config.llm.vision ? fullMessages : stripImages(fullMessages, IMAGE_GONE);
					sessions.remember(session.id, [...savedTalk, { role: "assistant", parts: [{ type: "text", text: body }] }]);
				}
				const sseBody = buildComposeBody({
					text: answerText,
					refinements: finalRefinements,
					continueUrl,
					contentKey: detected.contentKey,
					session,
				});
				const ms = Date.now() - started;
				logger.info(`创作 ${config.llm.label} ${config.llm.model} ${ok ? "成功" : "失败"} · ${ms}ms · ${answerText.length}字 · session=${session.id}`);
				res.writeHead(200, SSE_HEADERS);
				res.end(sseBody);
			} catch (err) {
				stats.errors += 1;
				const reason = err?.message ?? String(err);
				logger.error(`创作调用失败：${reason}`);
				const sseBody = buildComposeBody({
					text: formatFailureText(config.llm, reason),
					refinements: BLANK_REFINEMENTS,
					continueUrl,
					contentKey: detected.contentKey,
					session,
				});
				res.writeHead(200, SSE_HEADERS);
				res.end(sseBody);
			}
			return;
		}

		// 2) 视觉智能但模型不支持识图：直接返回说明
		if (feature === "vision" && !config.llm.vision) {
			const sseBody = buildSiriBody({
				text: noVisionText(config.llm),
				continueUrl,
				summary: "视觉智能",
				model: SIRI_VISION_MODEL_ID,
				session,
			});
			res.writeHead(200, SSE_HEADERS);
			res.end(sseBody);
			return;
		}

		// 3) Siri 对话 & 视觉智能：支持真流式 SSE + 画图/相册原图改图工具调用
		const isVision = feature === "vision";
		const canDraw = !isVision && Boolean(config.image?.enabled && config.image?.baseURL);
		const input = config.llm.vision ? fullMessages : stripImages(fullMessages);
		const systemPrompt = isVision ? config.llm.visionPrompt : config.llm.systemPrompt;
		const summary = isVision ? "视觉智能" : deriveSummary(fullMessages);
		const responseModel = isVision ? SIRI_VISION_MODEL_ID : SIRI_MODEL_ID;

		const siriStream = createSiriResponse({
			continueUrl,
			summary,
			contentKey: detected.contentKey,
			model: responseModel,
			session,
		});

		let streamStarted = false;
		const ensureTextStreamStarted = () => {
			if (streamStarted) return;
			streamStarted = true;
			res.writeHead(200, SSE_HEADERS);
			res.write(siriStream.start());
		};

		// 不带工具时（如视觉智能或未开画图）立即发出开头帧；带画图工具时延迟到收到首个文字分片再发，以便无缝切换 image_generator_call 外壳
		if (!canDraw) ensureTextStreamStarted();

		let emittedAny = false;
		try {
			const result = await streamModelImpl(config.llm, input, {
				system: systemPrompt,
				tools: canDraw ? [IMAGE_TOOL] : undefined,
				getAuthToken,
				timeZone: config.timeZone,
				logger,
				onDelta(chunk) {
					if (!chunk || res.writableEnded) return;
					ensureTextStreamStarted();
					emittedAny = true;
					res.write(siriStream.delta(chunk));
				},
			});

			// 模型触发了画图 / 相册改图工具调用（两段式真流式：立刻发 generating 首包防 iOS 超时！）
			const drawCall = canDraw ? result.toolCalls?.find(t => t.name === IMAGE_TOOL.name) : null;
			if (drawCall && !emittedAny) {
				stats.intercepted.image += 1;
				const prompt = String(drawCall.arguments?.prompt || "").trim() || userText(fullMessages);
				const caption = String(drawCall.arguments?.caption || "").trim() || result.text.trim() || prompt;
				const sourceImage = drawCall.arguments?.use_source_image !== false ? findLatestImage(fullMessages) : null;
				const modeTag = sourceImage ? "相册改图" : "文生图";
				logger.info(`触发${modeTag} model=${config.image.model} hasSourceImage=${Boolean(sourceImage)} session=${session.id}`);

				const imgStream = createSiriImageStream({ prompt, summary, continueUrl, session });
				res.writeHead(200, SSE_HEADERS);
				res.write(imgStream.begin());

				try {
					const bytes = await generateOrEditImage({
						imageCfg: config.image,
						prompt,
						sourceImage,
						getAuthToken,
						timeoutSec: Math.max(15, config.llm.timeout - Math.floor((Date.now() - started) / 1000)),
					});
					const published = imageStore.publish(bytes);
					const savedTalk = config.llm.vision ? fullMessages : stripImages(fullMessages, IMAGE_GONE);
					sessions.remember(session.id, [...savedTalk, { role: "assistant", parts: [{ type: "text", text: caption }] }]);
					logger.info(`${modeTag}成功 ${config.image.model} · ${Date.now() - started}ms · ${published.width}x${published.height} · ${bytes.length}B · ${published.filename}`);
					if (!res.writableEnded) {
						res.end(imgStream.complete({ url: published.url, width: published.width, height: published.height, caption }));
					}
				} catch (imgErr) {
					stats.errors += 1;
					const reason = imgErr?.message ?? String(imgErr);
					logger.error(`${modeTag}失败：${reason}`);
					if (!res.writableEnded) {
						res.end(imgStream.fail(["画图/改图失败", `模型：${config.image.model}`, `原因：${reason}`].join("\n")));
					}
				}
				return;
			}

			ensureTextStreamStarted();
			const finalText = result.text.trim();
			if (!finalText) {
				res.write(siriStream.delta(formatFailureText(config.llm, "模型没有返回内容。")));
				res.end(siriStream.finish({ summary, model: responseModel }));
				logger.warn(`${ACTION_LABEL[feature]} 模型返回空内容 · ${Date.now() - started}ms`);
				return;
			}

			const finalSummary = isVision ? visionSummary(finalText) : summary;
			res.end(siriStream.finish({ summary: finalSummary, model: responseModel }));

			const savedTalk = config.llm.vision ? fullMessages : stripImages(fullMessages, IMAGE_GONE);
			sessions.remember(session.id, [...savedTalk, { role: "assistant", parts: [{ type: "text", text: finalText }] }]);

			const ms = Date.now() - started;
			const searchTag = result.searchQueries?.length ? ` · 联网搜索(${result.searchQueries.length})` : "";
			logger.info(
				`${ACTION_LABEL[feature]} ${config.llm.label} ${config.llm.displayModel || config.llm.model} 成功（真流式${searchTag}）· 首字 ${result.firstTokenMs ?? ms}ms · 总计 ${ms}ms · ${result.chunks}帧 · ${finalText.length}字 · session=${session.id}`,
			);
		} catch (err) {
			stats.errors += 1;
			const reason = err?.message ?? String(err);
			logger.error(`${ACTION_LABEL[feature]} 流式调用失败：${reason}`);
			if (!res.writableEnded) {
				ensureTextStreamStarted();
				const errText = emittedAny ? `\n\n[流式中断：${reason}]` : formatFailureText(config.llm, reason, imageHint(err));
				res.write(siriStream.delta(errText));
				res.end(siriStream.finish({ summary, model: responseModel }));
			}
		}
	}

	async function handleRequest(req, res) {
		stats.totalRequests += 1;
		const urlPath = req.url || "/";
		const host = parseHostHeader(req);

		if (urlPath === "/_health" || urlPath.startsWith("/_health?")) {
			return handleHealth(req, res);
		}

		// 若在 443 端口启用了同端口 SNI DoH 分流，将 DoH 域名的请求转交 DoH 处理器
		if (dohOption?.domain && host === dohOption.domain && dohOption.handler) {
			return dohOption.handler(req, res);
		}

		// 只处理明确的白名单千问域名，屏蔽随机 IP 扫描流量
		if (!ALLOWED_HOSTS.has(host)) {
			stats.blocked += 1;
			logger.warn(`拒绝未知 Host 请求：host="${host}" path="${urlPath}" ip=${normalizeIp(req.socket?.remoteAddress)}`);
			res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Not Found");
			return;
		}

		// 拦截本地托管的生成/改图图片拉取（复用 prod-yabuli.qianwen.com，避免 VPN 下额外配置 OSS 域名；同时兼容旧 OSS 域名）
		if ((host === SIRI_HOST || host === IMAGE_HOST) && req.method === "GET" && urlPath.startsWith(IMAGE_PATH_PREFIX)) {
			const cleanPath = urlPath.split("?")[0];
			const filename = cleanPath.slice(IMAGE_PATH_PREFIX.length);
			const cached = imageStore.get(filename);
			if (cached) {
				logger.info(`下发托管图片 ${filename} (${cached.mime}, ${cached.bytes.length}B)`);
				res.writeHead(200, {
					"Content-Type": cached.mime,
					"Content-Length": String(cached.bytes.length),
					"Cache-Control": "private, max-age=1800",
				});
				res.end(cached.bytes);
				return;
			}
			res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Image Not Found");
			return;
		}

		const isSiriRoute = host === SIRI_HOST && req.method === "POST" && SIRI_RESPONSE_PATH_RE.test(urlPath);
		const isAccountRoute = host === OAUTH_HOST && req.method === "GET" && ACCOUNT_ME_PATH_RE.test(urlPath);

		if (isSiriRoute || isAccountRoute) {
			const access = checkAccess(req, config.security, rateLimiter);
			if (!access.allowed) {
				stats.blocked += 1;
				logger.warn(`访问控制拦截 [${access.status}] host=${host} path=${urlPath} ip=${access.ip} reason=${access.reason}`);
				res.writeHead(access.status, { "Content-Type": "application/json; charset=utf-8" });
				res.end(JSON.stringify({ error: "forbidden", message: access.reason }));
				return;
			}
			try {
				if (isSiriRoute) return await handleSiriResponses(req, res, access);
				if (isAccountRoute) return await handleAccountMe(req, res, access);
			} catch (err) {
				stats.errors += 1;
				logger.error(`请求处理未捕获异常 host=${host} path=${urlPath}: ${err?.stack ?? err}`);
				if (!res.headersSent) {
					res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
					res.end(JSON.stringify({ error: "internal_error" }));
				} else if (!res.writableEnded) {
					res.end();
				}
				return;
			}
		}

		// 其余未拦截路径（包括 OAuth 登录换 Token、OSS 图片、千问其他 API）：通过公共 DNS 透明反向代理透传
		stats.passthrough += 1;
		logger.info(`透明透传 ${req.method} https://${host}${urlPath} ua="${String(req.headers["user-agent"] ?? "").slice(0, 40)}"`);
		await passthroughHttps(req, res, { host, dnsResolver, logger });
	}

	const baseTls = tlsOptions ?? {
		cert: readFileSync(config.server.certFile),
		key: readFileSync(config.server.keyFile),
		minVersion: "TLSv1.2",
	};

	const serverTls = { ...baseTls, allowHTTP1: true };
	if (dohOption?.domain && dohOption?.cert && dohOption?.key) {
		const proxyCtx = tls.createSecureContext({ cert: baseTls.cert, key: baseTls.key, minVersion: "TLSv1.2" });
		const dohCtx = tls.createSecureContext({ cert: dohOption.cert, key: dohOption.key, minVersion: "TLSv1.2" });
		const dohHostLower = dohOption.domain.toLowerCase();
		serverTls.SNICallback = (servername, cb) => {
			const sni = String(servername || "").toLowerCase();
			cb(null, sni === dohHostLower ? dohCtx : proxyCtx);
		};
	}

	const server = http2.createSecureServer(serverTls, (req, res) => {
		handleRequest(req, res).catch(err => {
			logger.error(`顶层请求异常：${err?.stack ?? err}`);
			if (!res.headersSent) {
				res.writeHead(500);
				res.end("Internal Server Error");
			}
		});
	});

	server.on("tlsClientError", (err, tlsSocket) => {
		const ip = normalizeIp(tlsSocket?.remoteAddress);
		const sni = tlsSocket?.servername || "-";
		logger.warn(`TLS握手失败 ip=${ip} sni=${sni} err=${err?.code || ""} ${err?.message || err}`);
	});

	server.on("secureConnection", tlsSocket => {
		const sni = String(tlsSocket?.servername || "").toLowerCase();
		if (ALLOWED_HOSTS.has(sni)) {
			const ip = normalizeIp(tlsSocket?.remoteAddress);
			logger.info(`TLS握手成功 ip=${ip} sni=${sni} alpn=${tlsSocket.alpnProtocol || "http/1.1"}`);
		}
	});

	return { server, sessions, balanceClient, dnsResolver, stats };
}
