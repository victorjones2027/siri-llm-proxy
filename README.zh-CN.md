# siri-llm-proxy

[English](./README.md) | **简体中文**

> **手机零 App 安装 · 免开 VPN 直连海外大模型（Google Gemini / DeepSeek / OpenAI 兼容）**

基于开源项目 [SirilLM/siri-llm](https://github.com/SirilLM/siri-llm)（MIT License）的国行 iOS 千问协议研究成果，本项目将其改造为**零第三方依赖的独立服务端架构（纯 Node.js ESM + Cloudflare Workers）**：

- **iPhone 不需要安装任何收费或免费代理 App**（无需 Surge / Loon / Quantumult X / Stash / Shadowrocket）；
- **iPhone 不需要开 VPN**，在 Wi-Fi 和 5G 蜂窝网络下直接通过系统原生加密 DNS（`.mobileconfig`）即可让国行 iOS Siri 调用海外大模型（如 **Google Vertex AI `gemini-3.5-flash` + Google Search 实时联网搜索 + `gemini-nano-banana-3` 画图与相册改图**）；
- **同时也完全兼容开 VPN 模式**（如 Karing 等免费代理工具，托管图片直接复用 `prod-yabuli.qianwen.com`，无需额外折腾阿里云 OSS 域名规则）。

---

## 系统架构

```text
┌──────────────────────────────────────────────────────────────────────┐
│  iPhone（零 App 安装，仅导入 1 个原生 .mobileconfig 描述文件）           │
│  ├─ 自签 Root CA（仅本机生成，私钥永不上传服务器）                        │
│  └─ 系统原生 DoH（指向 Cloudflare Worker 私有 DoH，仅改写千问域名）       │
└───────────────────────────────┬──────────────────────────────────────┘
                                │ HTTPS (HTTP/2, 443)
                                ▼
┌──────────────────────────────────────────────────────────────────────┐
│  公网 VPS（独立零依赖 Node.js 反代：siri-llm-proxy）                    │
│  ├─ 接管 prod-yabuli.qianwen.com（Siri 对话 / 写作工具 / 视觉智能 / 图） │
│  ├─ 接管 oauth2-open.qianwen.com（设置页账号名自定义）                  │
│  ├─ 未拦截路径通过公共 DNS 透明透传真实千问（防 DNS 死循环）             │
│  └─ 千问 JWT sub 白名单 + Host 白名单 + 速率限制                        │
└───────────────────────────────┬──────────────────────────────────────┘
                                │ HTTPS + X-Relay-Secret
                                ▼
┌──────────────────────────────────────────────────────────────────────┐
│  Cloudflare Worker 私有中转（deploy/cloudflare-gemini-relay.mjs）      │
│  ├─ /oauth2/token  -> oauth2.googleapis.com（GCP SA JWT 换 Token）     │
│  ├─ /vertex/...    -> aiplatform.googleapis.com（Vertex AI 原生流式）   │
│  └─ /v1beta/...    -> generativelanguage.googleapis.com               │
└───────────────────────────────┬──────────────────────────────────────┘
                                ▼
       Google Vertex AI（Gemini 3.5 Flash + Google Search + Nano Banana 3）
                   或 DeepSeek / 任意 OpenAI 兼容接口
```

### 为什么这套方案能做到「手机免 App + 免 VPN」？

1. **绕开代理 App**：利用 iOS 原生支持的 `com.apple.dnsSettings.managed`（DoH 加密 DNS）+ `com.apple.security.root`（自签根证书）二合一 `.mobileconfig` 描述文件。DoH 运行在 Cloudflare Worker 标准 `443` 端口（原生 HTTP/2 + 正式公信证书），只将千问域名解析到你的 VPS IP，并对 `AAAA` / `HTTPS(65)` 返回 `NODATA` 防止 5G/IPv6 绕过；其他所有国内/海外域名原样走阿里公共 DoH，不影响日常上网速度。
2. **绕开手机 VPN 与国内 VPS 墙**：国内 VPS 通过自带 `X-Relay-Secret` 鉴权的私有 Cloudflare Worker 中转访问 Google Vertex AI（`aiplatform.googleapis.com`）与 OAuth2 Token 端点，手机端全程无需开启任何 VPN。
3. **两段式防超时流式改图 + 同域名图片托管**：调用 `gemini-nano-banana-3` 画图/相册改图时，在检测到工具调用的瞬间立刻向 iPhone 发出 `image_generator_call.generating` 首包防止 Siri 10 秒超时；生成的图片直接托管在 `prod-yabuli.qianwen.com` 下，无论开不开 VPN 都能秒速拉取。

---

## 核心特性

- **Vertex AI 原生真流式 + Google Search 实时联网搜索**：原生对接 `:streamGenerateContent?alt=sse`，支持 `{ googleSearch: {} }` 与 `functionDeclarations`（`generate_image`）同请求共存，并支持 `thinkingConfig: { thinkingLevel: "LOW" }` 将 Siri 首字延迟压至 1～3 秒。
- **文生图 & 相册原图改图**：内置 `generate_image` 工具与 `gemini-nano-banana-3` 接入，支持对着相册照片直接说「把背景游客删掉」「换成傍晚光线」等连续改图。
- **全功能接管与独立开关**：
  - `ENABLE_CHAT=1`：Siri 语音/文字问答与多轮追问（自动剥离「嘿 Siri / 问千问」唤起词，支持会话上下文与照片记忆）
  - `ENABLE_COMPOSE=1`：iOS 写作工具「撰写」（自动拆分正文与 3 条修改建议）
  - `ENABLE_VISION=1`：iOS 视觉智能相机识图
  - `ENABLE_ACCOUNT=1`：iOS 设置页显示自定义模型名（如 `gemini-3.5-flash` 或 `deepseek-flash · ¥余额`）
- **零第三方依赖**：纯 Node.js 20+ 内置模块（`node:http2`、`node:crypto`、`node:tls`、`node:dns`），含零依赖 GCP Service Account RS256 OAuth2 JWT 签名与自动刷新。
- **纵深安全防护**：
  - 千问账号 JWT `sub` 白名单（`ALLOWED_QIANWEN_SUBS`），防止公网部署后被陌生人盗刷；
  - 严格 Host 白名单屏蔽扫描流量 + IP 速率限制；
  - Cloudflare Worker 中转强制校验 `X-Relay-Secret`，未携带返回 `404`；
  - CA 根私钥（`certs/ca.key`）仅留本地，绝不上传公网服务器；日志自动脱敏密钥。

---

## 目录结构

```text
siri-llm-proxy/
├── src/
│   ├── index.mjs                      # 服务入口（HTTPS HTTP/2+1.1 反代）
│   ├── server.mjs                     # 主路由（真流式 SSE + 两段式画图 + 图片托管 + 透传）
│   ├── llm.mjs                        # Vertex AI 原生流式（含 Google Search）与 OpenAI 兼容客户端
│   ├── vertex-auth.mjs                # 零依赖 GCP Service Account RS256 OAuth2 JWT 鉴权
│   ├── image.mjs                      # 文生图 / 相册改图（Nano Banana 3）与内存图片托管库
│   ├── session.mjs                    # 多轮对话与照片记忆
│   ├── balance.mjs                    # 账号名模板与 DeepSeek 余额查询
│   ├── doh.mjs                        # 零依赖 RFC 8484 DoH 解析/改写核心
│   ├── upstream-dns.mjs               # 独立公共 DNS 解析器（防透传死循环）
│   ├── passthrough.mjs                # 透明 HTTPS 透传
│   ├── security.mjs                   # JWT sub / IP / UA 白名单与限流
│   ├── config.mjs                     # 环境变量加载器
│   ├── logger.mjs                     # 脱敏分级日志
│   └── protocol/                      # 千问 Siri / 写作工具 / 视觉智能协议模块
├── deploy/
│   ├── cloudflare-doh-worker.mjs      # Cloudflare Worker 私有 DoH（iPhone 免 App 免 VPN 核心）
│   ├── cloudflare-gemini-relay.mjs    # Cloudflare Worker 私有 Google Vertex AI / Gemini 中转
│   └── siri-llm-proxy.service         # Linux systemd 服务配置
├── scripts/
│   ├── generate-certs.mjs             # 一键生成符合 iOS 规范的 Root CA 与 365 天 SAN 证书
│   ├── generate-mobileconfig.mjs      # 一键生成「Root CA + 私有 DoH」二合一 iOS 描述文件
│   ├── acme-dns01.mjs                 # 纯 Node.js ACME v2 DNS-01 证书申请工具（可选）
│   └── verify-remote.mjs              # 远程端到端自检脚本
└── test/
    ├── unit.test.mjs                  # 单元测试
    └── e2e.test.mjs                   # 本地真实 HTTPS 端到端测试
```

---

## 快速部署指南

### 第 1 步：本地生成自签 CA 与服务端证书

```bash
# 生成 ./certs/ca.crt、./certs/ca.key（仅留本地勿上传）与 ./certs/server.crt、./certs/server.key
node scripts/generate-certs.mjs
```

### 第 2 步：部署两个 Cloudflare Workers（免费版足够）

1. **私有 DoH Worker（`deploy/cloudflare-doh-worker.mjs`）**：
   - 绑定自定义子域名（例如 `edge.example.com`，建议避开 `doh.`/`dns.` 前缀）；
   - 在 Worker 环境变量中配置：
     - `TARGET_IPV4`：你的 VPS 公网 IP（如 `203.0.113.10`）
     - `DOH_PATH`：随机秘密路径（如 `/q/32位随机十六进制`，避免 `/dns-query` 触发常见 WAF 规则）
2. **私有 Google API 中转 Worker（`deploy/cloudflare-gemini-relay.mjs`，如使用海外 VPS 或直连 DeepSeek 可跳过）**：
   - 绑定自定义子域名（例如 `gm.example.com`）；
   - 添加 Secret `RELAY_SECRET`（随机强密钥）。

### 第 3 步：部署公网 VPS（Node.js 20+）

```bash
# 1. 将代码上传至 /opt/siri-llm-proxy，仅上传 server.crt / server.key（不要上传 ca.key！）
# 2. 复制 .env.example 为 /etc/siri-llm-proxy.env（chmod 600）并填入模型配置
#    - 若使用 Vertex AI，在 GCP IAM 创建最小权限服务账号（仅赋予 roles/aiplatform.user），
#      下载 JSON 放到 /etc/siri-llm-proxy-gcp.json（chmod 600）
# 3. 安装 systemd 服务并启动
cp deploy/siri-llm-proxy.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now siri-llm-proxy
systemctl status siri-llm-proxy
```

> 首次在 iPhone 上触发一次 Siri 请求后，查看日志 `/var/log/siri-llm-proxy/proxy-YYYY-MM-DD.log` 中打印的 `检测到千问账号 sub=...`，将其填入 `/etc/siri-llm-proxy.env` 的 `ALLOWED_QIANWEN_SUBS` 并重启服务，即可将代理锁定为仅你本人可用。

### 第 4 步：生成并安装 iPhone 描述文件（免 App · 免 VPN）

```bash
node scripts/generate-mobileconfig.mjs \
  --ca ./certs/ca.crt \
  --doh-url https://edge.example.com/q/YOUR_RANDOM_SECRET \
  --server-ip 203.0.113.10 \
  --out ./siri-llm-proxy.mobileconfig
```

1. 将生成的 `siri-llm-proxy.mobileconfig` 通过隔空投送（AirDrop）或临时下载链接安装到 iPhone；
2. 打开 **设置 > 通用 > VPN 与设备管理** 完成描述文件安装，并在 **DNS** 中勾选你的私有 DoH；
3. 打开 **设置 > 通用 > 关于本机 > 证书信任设置**，开启 **Siri LLM Proxy Root CA** 完全信任；
4. 打开 **设置 > Apple 智能与 Siri > 千问**，底部账号名变为 `gemini-3.5-flash` 即表示成功，无需开启 VPN 即可直接使用。

### 补充：若平时同时开启 VPN（如 Karing）

iOS 开启 VPN 后会接管系统 DoH，只需在 VPN 客户端中增加两条规则即可无缝共存：
- **静态 IP**：将 `prod-yabuli.qianwen.com` 和 `oauth2-open.qianwen.com` 指向你的 VPS 公网 IP；
- **分流规则**：将上述两个域名设为 **直连**（并开启「解析入站域名」与「启用 DNS 分流规则」）。
- （由于生成/改图结果直接托管在 `prod-yabuli.qianwen.com` 下，无需再额外配置阿里云 OSS 域名。）

---

## 本地测试

```bash
# 运行全部单元测试
node --test test/unit.test.mjs

# 运行本地真实 HTTPS 端到端测试（需配置 DEEPSEEK_API_KEY 环境变量）
node test/e2e.test.mjs
```

---

## 致谢与开源许可

- 本项目遵循 [MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE)（`SPDX-License-Identifier: LicenseRef-MITNC-1.0`）。
- 国行 iOS 千问协议逆向、SSE 事件帧格式、写作工具与视觉智能提示词设计参考改编自开源项目 [SirilLM/siri-llm](https://github.com/SirilLM/siri-llm)（原 `githubdulong/Script - BabyBackup/siri-llm`，MIT License），特此致谢！
