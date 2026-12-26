import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { AssistantMessage, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import type { MainContextSnapshot, SideTurn } from "./context.ts";

export const PROJECT_SAVED_LIMIT = 3;
export const GLOBAL_SAVED_LIMIT = 10;
export const EXPIRY_MS = 48 * 60 * 60 * 1000;

const MAX_TITLE_CHARS = 60;
const SAFE_ID_PATTERN = /^[a-zA-Z0-9-]+$/;
const SAFE_HASH_PATTERN = /^[a-f0-9]{16}$/;

export interface ProjectIdentity {
	readonly root: string;
	readonly hash: string;
	readonly name: string;
}

export interface ModelRef {
	provider: string;
	id: string;
}

export interface SavedSideTurn {
	id: number;
	question: string;
	answer: string;
	timestamp: number;
	source: Pick<AssistantMessage, "api" | "model" | "provider" | "timestamp">;
}

export interface SavedConversation {
	version: 1;
	id: string;
	title: string;
	projectHash: string;
	projectRoot: string;
	projectName: string;
	createdAt: number;
	updatedAt: number;
	snapshot: MainContextSnapshot | null;
	turns: SavedSideTurn[];
	compaction?: { through: number; text: string };
	pinnedModel?: ModelRef;
	thinkingLevel?: ModelThinkingLevel;
	modelLabel?: string;
}

export interface SavedConversationSummary {
	id: string;
	title: string;
	projectHash: string;
	projectRoot: string;
	projectName: string;
	createdAt: number;
	updatedAt: number;
	expiresAt: number;
	turnCount: number;
	messageCount: number;
	fresh: boolean;
	modelLabel?: string;
}

export interface SavedConversationMeta {
	title: string;
	projectHash: string;
	createdAt: number;
	updatedAt: number;
	expiresAt: number;
}

export type SaveLimitCheck =
	| { status: "ok" }
	| { status: "update" }
	| { status: "project_limit"; limit: number; candidates: SavedConversationSummary[] }
	| { status: "global_limit"; limit: number; candidates: SavedConversationSummary[] };

function sanitizeInlineText(text: string): string {
	return stripTerminalSequences(text)
		.replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

export function deriveConversationTitle({
	turns,
	customTitle,
}: {
	turns: readonly Pick<SideTurn, "question">[];
	customTitle?: string;
}): string {
	const raw = customTitle !== undefined ? sanitizeInlineText(customTitle) : "";
	const source = raw || sanitizeInlineText(turns[0]?.question ?? "");
	const fallback = source || "Saved side chat";
	if (fallback.length <= MAX_TITLE_CHARS) return fallback;
	return fallback.slice(0, MAX_TITLE_CHARS - 1).trimEnd() + "…";
}

export function formatRelativeTime(timestamp: number, now: number = Date.now()): string {
	const elapsed = Math.max(0, now - timestamp);
	const minute = 60_000;
	const hour = 60 * minute;
	const day = 24 * hour;
	if (elapsed < minute) return "just now";
	if (elapsed < hour) return `${Math.floor(elapsed / minute)}m ago`;
	if (elapsed < day) return `${Math.floor(elapsed / hour)}h ago`;
	return `${Math.floor(elapsed / day)}d ago`;
}

export function formatTimeRemaining(expiresAt: number, now: number = Date.now()): string {
	const remaining = Math.max(0, expiresAt - now);
	const minute = 60_000;
	const hour = 60 * minute;
	if (remaining < minute) return "<1m";
	if (remaining < hour) return `${Math.floor(remaining / minute)}m`;
	return `${Math.floor(remaining / hour)}h`;
}

function normalizeRealPath(dir: string): string {
	const resolved = resolve(dir);
	try {
		return realpathSync(resolved);
	} catch {
		return resolved;
	}
}

export function resolveProjectIdentity(cwd: string): ProjectIdentity {
	const start = normalizeRealPath(cwd);
	let current = start;
	let root = start;

	while (true) {
		if (existsSync(join(current, ".git"))) {
			root = current;
			break;
		}
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}

	const hash = createHash("sha256").update(root).digest("hex").slice(0, 16);
	const name = basename(root) || root;
	return { root, hash, name };
}

function isValidTurn(value: unknown): value is SavedSideTurn {
	if (!value || typeof value !== "object") return false;
	const turn = value as Record<string, unknown>;
	if (
		typeof turn.id !== "number" ||
		typeof turn.question !== "string" ||
		typeof turn.answer !== "string" ||
		typeof turn.timestamp !== "number"
	) {
		return false;
	}
	if (!turn.source || typeof turn.source !== "object") return false;
	const source = turn.source as Record<string, unknown>;
	return (
		typeof source.api === "string" &&
		typeof source.model === "string" &&
		typeof source.provider === "string" &&
		typeof source.timestamp === "number"
	);
}

function isValidSnapshot(value: unknown): value is MainContextSnapshot | null {
	if (value === null) return true;
	if (!value || typeof value !== "object") return false;
	const snap = value as Record<string, unknown>;
	return (
		typeof snap.cwd === "string" &&
		typeof snap.transcript === "string" &&
		typeof snap.projectContext === "string" &&
		typeof snap.messageCount === "number" &&
		typeof snap.truncated === "boolean" &&
		typeof snap.capturedAt === "number"
	);
}

function isValidSavedConversation(value: unknown): value is SavedConversation {
	if (!value || typeof value !== "object") return false;
	const data = value as Record<string, unknown>;
	if (data.version !== 1) return false;
	if (
		typeof data.id !== "string" ||
		!SAFE_ID_PATTERN.test(data.id) ||
		typeof data.title !== "string" ||
		typeof data.projectHash !== "string" ||
		!SAFE_HASH_PATTERN.test(data.projectHash) ||
		typeof data.projectRoot !== "string" ||
		typeof data.projectName !== "string" ||
		typeof data.createdAt !== "number" ||
		typeof data.updatedAt !== "number"
	) {
		return false;
	}
	if (!isValidSnapshot(data.snapshot)) return false;
	if (data.compaction !== undefined) {
		const summary = data.compaction as SavedConversation["compaction"];
		if (!summary || !Number.isSafeInteger(summary.through) || summary.through < 1 ||
			typeof summary.text !== "string" || !summary.text.trim()) return false;
	}
	if (!Array.isArray(data.turns) || !data.turns.every(isValidTurn)) return false;
	if (data.pinnedModel !== undefined) {
		if (
			!data.pinnedModel ||
			typeof data.pinnedModel !== "object" ||
			typeof (data.pinnedModel as Record<string, unknown>).provider !== "string" ||
			typeof (data.pinnedModel as Record<string, unknown>).id !== "string"
		) {
			return false;
		}
	}
	if (data.thinkingLevel !== undefined && typeof data.thinkingLevel !== "string") return false;
	if (data.modelLabel !== undefined && typeof data.modelLabel !== "string") return false;
	return true;
}

function toSummary(conv: SavedConversation): SavedConversationSummary {
	return {
		id: conv.id,
		title: conv.title,
		projectHash: conv.projectHash,
		projectRoot: conv.projectRoot,
		projectName: conv.projectName,
		createdAt: conv.createdAt,
		updatedAt: conv.updatedAt,
		expiresAt: conv.updatedAt + EXPIRY_MS,
		turnCount: conv.turns.length,
		messageCount: conv.turns.length * 2,
		fresh: conv.snapshot === null,
		modelLabel: conv.modelLabel,
	};
}

function toMeta(conv: SavedConversation): SavedConversationMeta {
	return {
		title: conv.title,
		projectHash: conv.projectHash,
		createdAt: conv.createdAt,
		updatedAt: conv.updatedAt,
		expiresAt: conv.updatedAt + EXPIRY_MS,
	};
}

export class SideHistoryStore {
	private readonly now: () => number;
	private readonly rootDirOverride?: string;

	constructor(options?: { now?: () => number; rootDir?: string }) {
		this.now = options?.now ?? (() => Date.now());
		this.rootDirOverride = options?.rootDir;
	}

	get historyDir(): string {
		return this.rootDirOverride ?? join(getAgentDir(), "pi-btw", "history");
	}

	private projectDir(projectHash: string): string {
		if (!SAFE_HASH_PATTERN.test(projectHash)) {
			throw new Error("Invalid project hash");
		}
		return join(this.historyDir, projectHash);
	}

	private filePath(projectHash: string, id: string): string {
		if (!SAFE_ID_PATTERN.test(id)) {
			throw new Error("Invalid conversation id");
		}
		return join(this.projectDir(projectHash), `${id}.json`);
	}

	private isExpired(conv: SavedConversation, currentNow: number): boolean {
		return currentNow - conv.updatedAt >= EXPIRY_MS;
	}

	private readFile(path: string): SavedConversation | null {
		try {
			const raw = readFileSync(path, "utf8");
			const parsed: unknown = JSON.parse(raw);
			return isValidSavedConversation(parsed) ? parsed : null;
		} catch {
			return null;
		}
	}

	private cleanupEmptyProjectDir(projectHash: string): void {
		const dir = this.projectDir(projectHash);
		try {
			if (readdirSync(dir).length === 0) {
				rmSync(dir, { recursive: true, force: true });
			}
		} catch {
			// Ignore if directory does not exist or cannot be removed.
		}
	}

	private writeAtomic(conv: SavedConversation): void {
		const dir = this.projectDir(conv.projectHash);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const target = this.filePath(conv.projectHash, conv.id);
		const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
		// Strip any accidental non-schema properties and guarantee no thinking fields are written.
		const payload: SavedConversation = {
			version: 1,
			id: conv.id,
			title: conv.title,
			projectHash: conv.projectHash,
			projectRoot: conv.projectRoot,
			projectName: conv.projectName,
			createdAt: conv.createdAt,
			updatedAt: conv.updatedAt,
			snapshot: conv.snapshot,
			...(conv.compaction ? { compaction: { through: conv.compaction.through, text: conv.compaction.text } } : {}),
			turns: conv.turns.map((turn) => ({
				id: turn.id,
				question: turn.question,
				answer: turn.answer,
				timestamp: turn.timestamp,
				source: {
					api: turn.source.api,
					model: turn.source.model,
					provider: turn.source.provider,
					timestamp: turn.source.timestamp,
				},
			})),
			...(conv.pinnedModel ? { pinnedModel: { provider: conv.pinnedModel.provider, id: conv.pinnedModel.id } } : {}),
			...(conv.thinkingLevel ? { thinkingLevel: conv.thinkingLevel } : {}),
			...(conv.modelLabel ? { modelLabel: conv.modelLabel } : {}),
		};
		try {
			writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
			renameSync(tmp, target);
		} catch (error) {
			rmSync(tmp, { force: true });
			throw error;
		}
	}

	private scanAll(): { active: SavedConversation[]; expiredRemoved: number } {
		const currentNow = this.now();
		const active: SavedConversation[] = [];
		let expiredRemoved = 0;

		let projectEntries: string[];
		try {
			projectEntries = readdirSync(this.historyDir);
		} catch {
			return { active, expiredRemoved };
		}

		for (const projectHash of projectEntries) {
			if (!SAFE_HASH_PATTERN.test(projectHash)) continue;
			const dir = this.projectDir(projectHash);
			let files: string[];
			try {
				files = readdirSync(dir);
			} catch {
				continue;
			}

			for (const file of files) {
				if (!file.endsWith(".json")) continue;
				const fullPath = join(dir, file);
				const conv = this.readFile(fullPath);
				if (!conv || conv.projectHash !== projectHash) continue;
				if (this.isExpired(conv, currentNow)) {
					rmSync(fullPath, { force: true });
					expiredRemoved++;
					continue;
				}
				active.push(conv);
			}

			this.cleanupEmptyProjectDir(projectHash);
		}

		active.sort((a, b) => b.updatedAt - a.updatedAt);
		return { active, expiredRemoved };
	}

	pruneExpired(): number {
		return this.scanAll().expiredRemoved;
	}

	listAll(): SavedConversationSummary[] {
		return this.scanAll().active.map(toSummary);
	}

	listProject(projectHash: string): SavedConversationSummary[] {
		return this.scanAll()
			.active.filter((conv) => conv.projectHash === projectHash)
			.map(toSummary);
	}

	has(projectHash: string, id: string): boolean {
		return this.load(projectHash, id) !== null;
	}

	load(projectHash: string, id: string): SavedConversation | null {
		if (!SAFE_HASH_PATTERN.test(projectHash) || !SAFE_ID_PATTERN.test(id)) return null;
		const path = this.filePath(projectHash, id);
		const conv = this.readFile(path);
		if (!conv) return null;
		if (this.isExpired(conv, this.now())) {
			rmSync(path, { force: true });
			this.cleanupEmptyProjectDir(projectHash);
			return null;
		}
		return conv;
	}

	checkSaveLimit(projectHash: string, id: string): SaveLimitCheck {
		const { active } = this.scanAll();
		if (active.some((conv) => conv.projectHash === projectHash && conv.id === id)) {
			return { status: "update" };
		}
		const projectSaved = active.filter((conv) => conv.projectHash === projectHash).map(toSummary);
		if (projectSaved.length >= PROJECT_SAVED_LIMIT) {
			return { status: "project_limit", limit: PROJECT_SAVED_LIMIT, candidates: projectSaved };
		}
		const globalSaved = active.map(toSummary);
		if (globalSaved.length >= GLOBAL_SAVED_LIMIT) {
			return { status: "global_limit", limit: GLOBAL_SAVED_LIMIT, candidates: globalSaved };
		}
		return { status: "ok" };
	}

	save(conversation: SavedConversation): SavedConversationMeta {
		const currentNow = this.now();
		const updated: SavedConversation = {
			...conversation,
			updatedAt: currentNow,
		};
		this.writeAtomic(updated);
		return toMeta(updated);
	}

	touch(projectHash: string, id: string): SavedConversationMeta | null {
		const existing = this.load(projectHash, id);
		if (!existing) return null;
		return this.save(existing);
	}

	delete(projectHash: string, id: string): boolean {
		if (!SAFE_HASH_PATTERN.test(projectHash) || !SAFE_ID_PATTERN.test(id)) return false;
		const path = this.filePath(projectHash, id);
		if (!existsSync(path)) return false;
		rmSync(path, { force: true });
		this.cleanupEmptyProjectDir(projectHash);
		return true;
	}

	clearProject(projectHash: string): number {
		const { active } = this.scanAll();
		const projectConvs = active.filter((conv) => conv.projectHash === projectHash);
		let deleted = 0;
		for (const conv of projectConvs) {
			if (this.delete(conv.projectHash, conv.id)) {
				deleted++;
			}
		}
		this.cleanupEmptyProjectDir(projectHash);
		return deleted;
	}
}
