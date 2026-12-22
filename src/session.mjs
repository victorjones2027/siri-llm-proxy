import { IMAGE_GONE } from "./protocol/siri.mjs";

/**
 * 内存会话存储：支持多轮追问（含图片上下文），带 TTL、会话数、消息数、字符数和图片配额控制。
 */
export class SessionStore {
	constructor({
		keepMs = 60 * 60 * 1000,
		keepSessions = 64,
		keepMessages = 24,
		keepChars = 24_000,
		keepPhotoChars = 8_000_000,
	} = {}) {
		this.keepMs = keepMs;
		this.keepSessions = keepSessions;
		this.keepMessages = keepMessages;
		this.keepChars = keepChars;
		this.keepPhotoChars = keepPhotoChars;
		/** @type {Map<string, { t: number, messages: { role: string, parts: object[] }[] }>} */
		this.sessions = new Map();
	}

	charsOf(messages) {
		return messages.reduce(
			(sum, message) => sum + message.parts.reduce((count, part) => count + (part.text?.length ?? 0), 0),
			0,
		);
	}

	fit(messages) {
		let kept = messages.slice(-this.keepMessages);
		while (kept.length && (kept[0].role !== "user" || this.charsOf(kept) > this.keepChars)) {
			kept = kept.slice(1);
		}
		return kept;
	}

	prune(now = Date.now()) {
		for (const [id, entry] of this.sessions) {
			if (now - entry.t >= this.keepMs) this.sessions.delete(id);
		}
		while (this.sessions.size > this.keepSessions) {
			const oldest = this.sessions.keys().next().value;
			if (oldest === undefined) break;
			this.sessions.delete(oldest);
		}
		// 从最新到最旧保留图片配额，超出配额的旧图片替换为占位说明
		let room = this.keepPhotoChars;
		const ids = [...this.sessions.keys()].reverse();
		for (const id of ids) {
			const entry = this.sessions.get(id);
			if (!entry) continue;
			const nextMessages = entry.messages.reduceRight((acc, msg) => {
				const parts = msg.parts.map(part => {
					if (part.type !== "image") return part;
					if (part.data.length > room) return { type: "text", text: IMAGE_GONE };
					room -= part.data.length;
					return part;
				});
				acc.unshift({ ...msg, parts });
				return acc;
			}, []);
			entry.messages = nextMessages;
		}
	}

	recall(id, now = Date.now()) {
		const entry = this.sessions.get(id);
		if (!entry) return [];
		if (now - entry.t >= this.keepMs) {
			this.sessions.delete(id);
			return [];
		}
		return entry.messages;
	}

	remember(id, messages, now = Date.now()) {
		const kept = this.fit(messages);
		if (!kept.length) return false;
		// 删除后重新插入以刷新 LRU 顺序
		this.sessions.delete(id);
		this.sessions.set(id, { t: now, messages: kept });
		this.prune(now);
		return true;
	}

	stats() {
		return { activeSessions: this.sessions.size };
	}
}
