import { presets, type OverlaySize, type loadLayout } from "./layout.ts";
import { highlightCode, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	CURSOR_MARKER,
	Editor,
	Input,
	fuzzyFilter,
	type EditorTheme,
	type Focusable,
	Markdown,
	type MarkdownTheme,
	matchesKey,
	type OverlayOptions,
	renderFakeCursor,
	sliceByColumn,
	truncateToWidth,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
	wrapTextWithAnsi,
	stripTerminalSequences,
} from "@earendil-works/pi-tui";
import type { SideConversation } from "./conversation.ts";
import { copySideChat } from "./copy.ts";
import type { SideTurn } from "./context.ts";
import {
	formatRelativeTime,
	formatTimeRemaining,
	type SavedConversationMeta,
	type SavedConversationSummary,
} from "./history.ts";
import { getFocusShortcut, type FocusShortcut } from "./shortcuts.ts";

function terminalText(text: string): string {
	return stripTerminalSequences(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SPINNER_INTERVAL_MS = 80;
const OVERLAY_MARGIN = 1;
const [FAKE_CURSOR_MARKER = "", FAKE_CURSOR_END_MARKER = ""] = renderFakeCursor("X").split("X");

function stripFakeCursor(line: string): string {
	let result = line;
	if (FAKE_CURSOR_MARKER) result = result.replaceAll(FAKE_CURSOR_MARKER, "");
	if (FAKE_CURSOR_END_MARKER) result = result.replaceAll(FAKE_CURSOR_END_MARKER, "");
	return result;
}

export function overlayOptions({ size, position: [x, y] }: ReturnType<typeof loadLayout>): OverlayOptions {
	// Render controls height so short terminals can still fit the input row.
	return { width: size.width, col: `${x}%`, row: `${y}%`, margin: OVERLAY_MARGIN };
}

type Choice = { label: string; model?: ReturnType<SideConversation["availableModels"]>[number] };

class ModelPicker {
	readonly input = new Input({ prompt: "Search: " });
	private choices: Choice[];
	private results: Choice[];
	private index: number;

	private readonly conversation: SideConversation;
	constructor(conversation: SideConversation) {
		this.conversation = conversation;
		this.choices = [
			{ label: "Use main agent's model" },
			...conversation.availableModels().map((model) => ({ label: `${model.provider}/${model.id}`, model })),
		];
		this.results = this.choices;
		this.index = Math.max(
			0,
			this.choices.findIndex((c) => c.label === conversation.pinnedLabel),
		);
	}

	handleInput(data: string): boolean {
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) return true;
		if (matchesKey(data, "enter")) {
			const choice = this.results[this.index];
			if (!choice) return false;
			this.conversation.selectModel(choice.model);
			return true;
		}
		if (matchesKey(data, "up")) this.index = Math.max(0, this.index - 1);
		else if (matchesKey(data, "down")) this.index = Math.max(0, Math.min(this.results.length - 1, this.index + 1));
		else {
			this.input.handleInput(data);
			this.results = fuzzyFilter(this.choices, this.input.getValue(), (c) => c.label);
			this.index = 0;
		}
		return false;
	}

	render({
		width,
		height,
		theme,
		focused,
		focusLabel,
	}: {
		width: number;
		height: number;
		theme: Theme;
		focused: boolean;
		focusLabel: string;
	}): string[] {
		const borderColor = focused ? "borderAccent" : "borderMuted";
		const row = (s: string) =>
			theme.fg(borderColor, "│") +
			padRightVisible({ text: truncateToWidth(s, width, "…"), targetWidth: width }) +
			theme.fg(borderColor, "│");
		const inputLine = this.input.render(width)[0] ?? "";
		const lines = [
			row(theme.bold(" Side model · ↑↓ move · Enter select · Esc cancel")),
			row(focused ? inputLine : stripFakeCursor(inputLine)),
		];
		const count = Math.max(1, height - 3);
		const start = Math.max(0, this.index - count + 1);
		if (!this.results.length) lines.push(row(" No matching models"));
		for (const [i, choice] of this.results.slice(start, start + count).entries()) {
			const label = terminalText(choice.label).replace(/[\n\t]/g, " ");
			lines.push(row(i + start === this.index ? theme.fg("accent", " › " + label) : "   " + label));
		}
		lines.push(
			row(
				theme.fg(
					"muted",
					focused
						? " Next request shares context and chat history with the selected provider."
						: ` ${focusLabel} return to side chat`,
				),
			),
		);
		return lines.slice(0, height);
	}
}

export type OverlaySaveResult =
	| { status: "saved"; title: string; replacedTitle?: string }
	| { status: "error"; message: string }
	| {
			status: "limit_reached";
			scope: "project" | "global";
			limit: number;
			candidates: SavedConversationSummary[];
			replace: (target: SavedConversationSummary) => OverlaySaveResult;
	  };

class ReplacePicker {
	private index = 0;
	private readonly scope: "project" | "global";
	private readonly limit: number;
	private readonly candidates: SavedConversationSummary[];
	private readonly now: () => number;
	private readonly onSelect: (candidate: SavedConversationSummary) => void;
	private readonly onCancel: () => void;

	constructor({
		scope,
		limit,
		candidates,
		now,
		onSelect,
		onCancel,
	}: {
		scope: "project" | "global";
		limit: number;
		candidates: SavedConversationSummary[];
		now: () => number;
		onSelect: (candidate: SavedConversationSummary) => void;
		onCancel: () => void;
	}) {
		this.scope = scope;
		this.limit = limit;
		this.candidates = candidates;
		this.now = now;
		this.onSelect = onSelect;
		this.onCancel = onCancel;
	}

	handleInput(data: string): boolean {
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.onCancel();
			return true;
		}
		if (matchesKey(data, "enter")) {
			const choice = this.candidates[this.index];
			if (!choice) return false;
			this.onSelect(choice);
			return true;
		}
		if (matchesKey(data, "up")) {
			this.index = Math.max(0, this.index - 1);
		} else if (matchesKey(data, "down")) {
			this.index = Math.min(this.candidates.length - 1, this.index + 1);
		}
		return false;
	}

	render({
		width,
		height,
		theme,
		focused,
		focusLabel,
	}: {
		width: number;
		height: number;
		theme: Theme;
		focused: boolean;
		focusLabel: string;
	}): string[] {
		const borderColor = focused ? "borderAccent" : "borderMuted";
		const row = (s: string) =>
			theme.fg(borderColor, "│") +
			padRightVisible({ text: truncateToWidth(s, width, "…"), targetWidth: width }) +
			theme.fg(borderColor, "│");

		const scopeLabel = this.scope === "project" ? "Project" : "Global";
		const lines = [
			row(theme.bold(` ${scopeLabel} limit (${this.limit}/${this.limit}) · Replace a saved chat · Enter select · Esc cancel`)),
		];

		const count = Math.max(1, height - 2);
		const start = Math.max(0, this.index - count + 1);
		const currentNow = this.now();
		for (const [i, item] of this.candidates.slice(start, start + count).entries()) {
			const cleanTitle = terminalText(item.title).replace(/[\n\t]/g, " ");
			const prefix =
				this.scope === "global" ? `[${terminalText(item.projectName).replace(/[\n\t]/g, " ")}] ` : "";
			const meta = `${item.messageCount} msgs · ${formatRelativeTime(item.updatedAt, currentNow)}`;
			const label = `${prefix}${cleanTitle} · ${meta}`;
			lines.push(row(i + start === this.index ? theme.fg("accent", " › " + label) : "   " + label));
		}

		lines.push(
			row(
				theme.fg(
					"muted",
					focused
						? " Replacing permanently deletes the chosen saved conversation."
						: ` ${focusLabel} return to side chat`,
				),
			),
		);
		return lines.slice(0, height);
	}
}

export interface BtwOverlayOptions {
	size?: OverlaySize;
	focusShortcut?: FocusShortcut;
	tui: TUI;
	theme: Theme;
	keybindings: KeybindingsManager;
	conversation: SideConversation;
	getModelLabel: () => string | undefined;
	done: () => void;
	onDispose?: () => void;
	onNavigate?: (destination: "new" | "history", notify: (message: string) => void) => void;
	onAction?: (action: "compact" | "inject" | "summarize") => Promise<string>;
	onSave?: (customTitle?: string) => OverlaySaveResult;
	now?: () => number;
}

export function resolveMaxOverlayHeight(termRows: number, size: OverlaySize = presets.medium): number {
	const rows = Number.isFinite(termRows) && termRows > 0 ? Math.floor(termRows) : 24;
	const availHeight = Math.max(1, rows - OVERLAY_MARGIN * 2);
	const parsed = Math.floor((rows * size.height) / 100);
	return Math.max(1, Math.min(Math.max(6, parsed), availHeight));
}

function createMarkdownTheme(theme: Theme): MarkdownTheme {
	return {
		heading: (text) => theme.fg("mdHeading", text),
		link: (text) => theme.fg("mdLink", text),
		linkUrl: (text) => theme.fg("mdLinkUrl", text),
		code: (text) => theme.fg("mdCode", text),
		codeBlock: (text) => theme.fg("mdCodeBlock", text),
		codeBlockBorder: (text) => theme.fg("mdCodeBlockBorder", text),
		quote: (text) => theme.fg("mdQuote", text),
		quoteBorder: (text) => theme.fg("mdQuoteBorder", text),
		hr: (text) => theme.fg("mdHr", text),
		listBullet: (text) => theme.fg("mdListBullet", text),
		bold: (text) => theme.bold(text),
		italic: (text) => theme.italic(text),
		underline: (text) => theme.underline(text),
		strikethrough: (text) => theme.strikethrough(text),
		highlightCode: (code, lang) => {
			try {
				return highlightCode(code, lang);
			} catch {
				return code.split("\n").map((line) => theme.fg("mdCodeBlock", line));
			}
		},
	};
}

function createEditorTheme(theme: Theme, isFocused: () => boolean): EditorTheme {
	return {
		borderColor: (text) => theme.fg(isFocused() ? "border" : "borderMuted", text),
		selectList: {
			selectedPrefix: (text) => theme.fg("accent", text),
			selectedText: (text) => theme.fg("accent", text),
			description: (text) => theme.fg("muted", text),
			scrollInfo: (text) => theme.fg("muted", text),
			noMatch: (text) => theme.fg("muted", text),
		},
	};
}

function padRightVisible({ text, targetWidth }: { text: string; targetWidth: number }): string {
	const current = visibleWidth(text);
	if (current === targetWidth) return text;
	if (current > targetWidth) {
		const clipped = sliceByColumn(text, 0, targetWidth, true);
		const clippedWidth = visibleWidth(clipped);
		return clipped + " ".repeat(Math.max(0, targetWidth - clippedWidth));
	}
	return text + " ".repeat(targetWidth - current);
}

function buildTopBorder({
	width,
	theme,
	modelLabel,
	thinking,
	fresh,
	focused,
	savedMeta,
	now,
}: {
	fresh: boolean;
	focused: boolean;
	width: number;
	theme: Theme;
	modelLabel: string | undefined;
	thinking: string | undefined;
	savedMeta?: SavedConversationMeta;
	now: number;
}): string {
	const border = (str: string) => theme.fg(focused ? "borderAccent" : "borderMuted", str);
	const innerWidth = Math.max(0, width - 2);
	if (innerWidth === 0) return border("╭╮").slice(0, width);

	const titleTag = focused ? theme.bold(theme.fg("accent", "/btw")) : theme.fg("muted", "/btw");
	const savedTag = focused ? theme.fg("accent", "Saved") : theme.fg("muted", "Saved");
	const titleCandidates: string[] = savedMeta
		? (() => {
				const remaining = formatTimeRemaining(savedMeta.expiresAt, now);
				return [
					` ${titleTag} ${theme.fg("muted", fresh ? "fresh ·" : "Side chat ·")} ${savedTag} ${theme.fg("muted", `· Expires in ${remaining}`)} `,
					` ${titleTag} ${theme.fg("muted", fresh ? "fresh ·" : "·")} ${savedTag} ${theme.fg("muted", `· Expires in ${remaining}`)} `,
					` ${titleTag} ${theme.fg("muted", fresh ? "fresh ·" : "·")} ${savedTag} ${theme.fg("muted", `· ${remaining}`)} `,
					` ${titleTag} ${theme.fg("muted", fresh ? "fresh · Saved" : "Saved")} `,
					` ${titleTag} `,
				];
			})()
		: [
				` ${titleTag} ${theme.fg("muted", fresh ? "fresh · Ephemeral" : "Side chat · Ephemeral")} `,
				` ${titleTag} ${theme.fg("muted", fresh ? "fresh · Ephemeral" : "· Ephemeral")} `,
				` ${titleTag} ${theme.fg("muted", fresh ? "fresh" : "Side chat")} `,
				` ${titleTag} `,
			];

	const status = thinking ? `${thinking} · read-only` : "read-only";
	const cleanModel = modelLabel ? terminalText(modelLabel).replace(/[\n\t]/g, " ") : "";
	const fullRightRaw = cleanModel ? ` ${cleanModel} · ${status} ` : ` ${status} `;

	// 1. Prefer the richest title that fits alongside the full model + status label.
	for (const title of titleCandidates) {
		const titleWidth = visibleWidth(title);
		const rightWidth = visibleWidth(fullRightRaw);
		if (titleWidth + rightWidth + 3 <= innerWidth) {
			const middleLen = innerWidth - 1 - titleWidth - rightWidth - 1;
			return `${border("╭─")}${title}${border("─".repeat(middleLen))}${theme.fg("dim", fullRightRaw)}${border("─╮")}`;
		}
	}

	// 2. Otherwise allow truncating the model label while keeping status visible.
	for (const title of titleCandidates) {
		const titleWidth = visibleWidth(title);
		const labelSpace = innerWidth - titleWidth - visibleWidth(`  · ${status} `) - 3;
		if (cleanModel && labelSpace >= 6) {
			const label = truncateToWidth(cleanModel, labelSpace, "…");
			const rightRaw = ` ${label} · ${status} `;
			const rightWidth = visibleWidth(rightRaw);
			if (titleWidth + rightWidth + 3 <= innerWidth) {
				const middleLen = innerWidth - 1 - titleWidth - rightWidth - 1;
				return `${border("╭─")}${title}${border("─".repeat(middleLen))}${theme.fg("dim", rightRaw)}${border("─╮")}`;
			}
		}
	}

	// 3. Fit title + status only.
	const statusRaw = ` ${status} `;
	for (const title of titleCandidates) {
		const titleWidth = visibleWidth(title);
		const rightWidth = visibleWidth(statusRaw);
		if (titleWidth + rightWidth + 3 <= innerWidth) {
			const middleLen = innerWidth - 1 - titleWidth - rightWidth - 1;
			return `${border("╭─")}${title}${border("─".repeat(middleLen))}${theme.fg("dim", statusRaw)}${border("─╮")}`;
		}
	}

	// 4. Fit title alone.
	for (const title of titleCandidates) {
		const titleWidth = visibleWidth(title);
		if (titleWidth + 2 <= innerWidth) {
			const rightLen = innerWidth - 1 - titleWidth;
			return `${border("╭─")}${title}${border("─".repeat(rightLen))}${border("╮")}`;
		}
	}

	const compact = truncateToWidth(titleCandidates.at(-1)!, innerWidth, "…");
	const rest = Math.max(0, innerWidth - visibleWidth(compact));
	return `${border("╭")}${compact}${border("─".repeat(rest))}${border("╮")}`;
}

function buildDividerLine({
	width,
	theme,
	editorDivider,
	linesAbove,
	linesBelow,
	focused,
}: {
	width: number;
	theme: Theme;
	editorDivider: string;
	linesAbove: number;
	linesBelow: number;
	focused: boolean;
}): string {
	const border = (str: string) => theme.fg(focused ? "borderAccent" : "borderMuted", str);
	const ruleColor = focused ? "border" : "borderMuted";
	const innerWidth = Math.max(0, width - 2);
	if (innerWidth === 0) return border("├┤").slice(0, width);

	// Preserve Editor's own multiline scroll indicator when the input itself scrolls.
	if (editorDivider.includes("more")) {
		return `${border("├")}${padRightVisible({ text: editorDivider, targetWidth: innerWidth })}${border("┤")}`;
	}

	const parts: string[] = [];
	if (linesAbove > 0) parts.push(`↑ ${linesAbove}`);
	if (linesBelow > 0) parts.push(`↓ ${linesBelow}`);

	if (parts.length === 0) {
		return `${border("├")}${theme.fg(ruleColor, "─".repeat(innerWidth))}${border("┤")}`;
	}

	const badge = ` ${parts.join(" · ")} `;
	const badgeWidth = visibleWidth(badge);
	if (badgeWidth + 2 > innerWidth) {
		return `${border("├")}${theme.fg(ruleColor, "─".repeat(innerWidth))}${border("┤")}`;
	}

	const leftRuleLen = innerWidth - badgeWidth - 1;
	return `${border("├")}${theme.fg(ruleColor, "─".repeat(leftRuleLen))}${theme.fg("muted", badge)}${theme.fg(ruleColor, "─")}${border("┤")}`;
}

/**
 * Interactive floating overlay for `/btw` side conversations.
 *
 * Features:
 * - Scrollable Markdown transcript with auto-follow during streaming
 * - Embedded multiline Pi `Editor` (Enter submits, Shift+Enter inserts newline)
 * - `Esc` dismisses while preserving conversation + input draft
 * - `Ctrl+C` cancels an active stream (or clears input / closes when idle)
 * - Keyboard and mouse-wheel scrolling
 */
const inlineCommands = [
	["/model", "Select side model"],
	["/new", "Start a new ephemeral chat"],
	["/history", "Browse saved project chats"],
	["/save", "Save side chat"],
	["/compact", "Condense side context"],
	["/copy", "Copy latest reply"],
	["/copy all", "Copy all exchanges"],
	["/inject", "Share transcript with next main turn"],
	["/summarize", "Share summary with next main turn"],
] as const;

export class BtwOverlay implements Component, Focusable {
	readonly capturesViewportInput = true;

	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly conversation: SideConversation;
	private picker?: ModelPicker;
	private replacePicker?: ReplacePicker;
	private readonly getModelLabel: () => string | undefined;
	private readonly done: () => void;
	private readonly onDispose: (() => void) | undefined;
	private readonly onAction: BtwOverlayOptions["onAction"];
	private suggestionIndex = 0;
	private suggestionsHidden = false;
	private readonly onSave: ((customTitle?: string) => OverlaySaveResult) | undefined;
	private readonly now: () => number;
	private readonly focusShortcut: FocusShortcut;

	private readonly editor: Editor;
	private readonly markdownTheme: MarkdownTheme;
	private readonly markdownByTurn = new Map<number, { markdown: Markdown; answer: string }>();
	private readonly unsubscribe: () => void;

	private _focused = false;
	private scrollTop = 0;
	private followEnd = true;
	private lastContentHeight = 0;
	private lastViewportHeight = 1;
	private lastEditorStartRow = 0;
	private lastEditorHeight = 0;
	private editorRowOffset = 0;
	private spinnerIndex = 0;
	private spinnerTimer: ReturnType<typeof setInterval> | undefined;
	private disposed = false;

	private cachedContentWidth: number | undefined;
	private cachedContentKey: string | undefined;
	private cachedContentLines: string[] | undefined;

	private readonly size: OverlaySize;
	constructor(options: BtwOverlayOptions) {
		this.size = options.size ?? presets.medium;
		this.focusShortcut = options.focusShortcut ?? getFocusShortcut();
		this.tui = options.tui;
		this.theme = options.theme;
		this.keybindings = options.keybindings;
		this.conversation = options.conversation;
		this.getModelLabel = options.getModelLabel;
		this.done = options.done;
		this.onDispose = options.onDispose;
		this.onAction = options.onAction;
		this.onSave = options.onSave;
		this.now = options.now ?? (() => Date.now());

		this.markdownTheme = createMarkdownTheme(this.theme);
		this.editor = new Editor(this.tui, createEditorTheme(this.theme, () => this._focused), { paddingX: 1 });
		if (this.conversation.draft) {
			this.editor.setText(this.conversation.draft);
		}
		this.editor.disableSubmit = this.conversation.isStreaming;

		this.editor.onChange = () => {
			this.suggestionIndex = 0;
			this.suggestionsHidden = false;
			this.conversation.draft = this.editor.getExpandedText();
		};

		this.editor.onSubmit = (text) => {
			const trimmed = text.trim();
			if (!trimmed || this.conversation.isStreaming || this.conversation.isDisposed) {
				return;
			}
			this.conversation.draft = "";
			if (trimmed === "/new" || trimmed === "/history") {
				options.onNavigate?.(trimmed === "/new" ? "new" : "history", (text) => {
					if (this.disposed) return;
					this.footerNotice = { text, tone: "info" };
					this.tui.requestRender();
				});
				return;
			}
			if (trimmed === "/compact" || trimmed === "/inject" || trimmed === "/summarize") {
				void this.handleAction(trimmed === "/compact" ? "compact" : trimmed === "/inject" ? "inject" : "summarize");
				return;
			}
			if (/^\/copy(?:\s+all)?$/.test(trimmed)) {
				void this.handleCopy(trimmed !== "/copy");
				return;
			}
			if (trimmed === "/model") {
				this.picker = new ModelPicker(this.conversation);
				this.picker.input.focused = this.focused;
				this.tui.requestRender();
				return;
			}
			if (trimmed === "/save" || /^\/save\s/.test(trimmed)) {
				const customTitle = trimmed === "/save" ? undefined : trimmed.slice(5).trim() || undefined;
				this.handleSaveCommand(customTitle);
				return;
			}
			this.followEnd = true;
			void this.conversation.submit(trimmed);
		};

		this.unsubscribe = this.conversation.subscribe(() => {
			if (this.disposed) return;
			this.editor.disableSubmit = this.conversation.isStreaming;
			this.syncSpinner();
			this.clearContentCache();
			this.tui.requestRender();
		});

		this.syncSpinner();
	}

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		if (this._focused === value) return;
		this._focused = value;
		if (!value) this.footerNotice = undefined;
		this.editor.focused = value;
		if (this.picker) this.picker.input.focused = value;
		this.tui.requestRender();
	}

	private syncSpinner(): void {
		const shouldRun = !this.disposed && this.conversation.isStreaming;
		if (shouldRun && !this.spinnerTimer) {
			this.spinnerTimer = setInterval(() => {
				if (this.disposed || !this.conversation.isStreaming) {
					this.stopSpinner();
					return;
				}
				this.spinnerIndex = (this.spinnerIndex + 1) % SPINNER_FRAMES.length;
				this.clearContentCache();
				this.tui.requestRender();
			}, SPINNER_INTERVAL_MS);
			this.spinnerTimer.unref();
		} else if (!shouldRun && this.spinnerTimer) {
			this.stopSpinner();
		}
	}

	private stopSpinner(): void {
		if (!this.spinnerTimer) return;
		clearInterval(this.spinnerTimer);
		this.spinnerTimer = undefined;
	}

	private clearContentCache(): void {
		this.cachedContentWidth = undefined;
		this.cachedContentKey = undefined;
		this.cachedContentLines = undefined;
	}

	private scrollBy(delta: number): void {
		if (delta === 0) return;
		const maxScrollTop = Math.max(0, this.lastContentHeight - this.lastViewportHeight);
		const start = this.followEnd ? maxScrollTop : this.scrollTop;
		const next = Math.max(0, Math.min(maxScrollTop, start + delta));
		const nextFollowEnd = next >= maxScrollTop;
		if (next === this.scrollTop && nextFollowEnd === this.followEnd) {
			return;
		}
		this.scrollTop = next;
		this.followEnd = nextFollowEnd;
		this.tui.requestRender();
	}

	private scrollToTop(): void {
		const maxScrollTop = Math.max(0, this.lastContentHeight - this.lastViewportHeight);
		const nextFollowEnd = maxScrollTop === 0;
		if (this.scrollTop === 0 && this.followEnd === nextFollowEnd) return;
		this.scrollTop = 0;
		this.followEnd = nextFollowEnd;
		this.tui.requestRender();
	}

	private scrollToBottom(): void {
		const maxScrollTop = Math.max(0, this.lastContentHeight - this.lastViewportHeight);
		if (this.scrollTop === maxScrollTop && this.followEnd) return;
		this.scrollTop = maxScrollTop;
		this.followEnd = true;
		this.tui.requestRender();
	}

	private async handleAction(action: "compact" | "inject" | "summarize"): Promise<void> {
		this.footerNotice = { text: action === "compact" ? "Compacting side chat…" : "Preparing handoff…", tone: "info" };
		try {
			if (!this.onAction) throw new Error("Side command unavailable.");
			const text = await this.onAction(action);
			this.footerNotice = { text, tone: "info" };
		} catch (error) {
			this.footerNotice = { text: error instanceof Error ? error.message : "Side command failed.", tone: "warning" };
		}
		if (!this.disposed) this.tui.requestRender();
	}

	private async handleCopy(all: boolean): Promise<void> {
		const result = await copySideChat(this.conversation.turns, all);
		if (this.disposed) return;
		this.footerNotice = { text: result.text, tone: result.tone === "info" ? "info" : "warning" };
		this.tui.requestRender();
	}

	private footerNotice?: { text: string; tone: "info" | "warning" };

	private applySaveResult(result: OverlaySaveResult): void {
		if (result.status === "saved") {
			this.footerNotice = {
				text: result.replacedTitle
					? `Replaced "${result.replacedTitle}" · Saved: ${result.title}`
					: `Saved: ${result.title}`,
				tone: "info",
			};
			this.tui.requestRender();
			return;
		}
		if (result.status === "error") {
			this.footerNotice = { text: result.message, tone: "warning" };
			this.tui.requestRender();
			return;
		}
		this.replacePicker = new ReplacePicker({
			scope: result.scope,
			limit: result.limit,
			candidates: result.candidates,
			now: this.now,
			onSelect: (candidate) => {
				const next = result.replace(candidate);
				this.applySaveResult(next);
			},
			onCancel: () => {
				this.footerNotice = { text: "Save cancelled · Side chat remains ephemeral", tone: "warning" };
			},
		});
		this.tui.requestRender();
	}

	private handleSaveCommand(customTitle?: string): void {
		if (!this.onSave) {
			this.footerNotice = { text: "Saving is not available in this session", tone: "warning" };
			this.tui.requestRender();
			return;
		}
		this.applySaveResult(this.onSave(customTitle));
	}

	private handleModelCycle(data: string): boolean {
		const forward = this.keybindings.matches(data, "app.model.cycleForward");
		if (!forward && !this.keybindings.matches(data, "app.model.cycleBackward")) return false;
		this.footerNotice = this.conversation.cycleModel(forward ? 1 : -1)
			? undefined
			: { text: "No available models in scope · /model to select", tone: "warning" };
		this.tui.requestRender();
		return true;
	}

	private dismiss(): void {
		this.conversation.draft = this.editor.getExpandedText();
		this.done();
	}

	private suggestions() {
		const prefix = this.editor.getText();
		if (!this.focused || this.suggestionsHidden || !prefix.startsWith("/")) return [];
		return inlineCommands.filter(([command]) => command.startsWith(prefix));
	}

	private handleSuggestion(data: string): boolean {
		const items = this.suggestions();
		if (!items.length) return false;
		if (matchesKey(data, "escape")) this.suggestionsHidden = true;
		else if (matchesKey(data, "up") || matchesKey(data, "down")) {
			const delta = matchesKey(data, "up") ? -1 : 1;
			this.suggestionIndex = (this.suggestionIndex + delta + items.length) % items.length;
		} else {
			const [command] = items[this.suggestionIndex]!;
			if (!matchesKey(data, "tab") && !(matchesKey(data, "enter") && command !== this.editor.getText())) return false;
			this.editor.setText(command);
			this.suggestionsHidden = true;
		}
		this.tui.requestRender();
		return true;
	}

	handleInput(data: string): void {
		if (this.replacePicker) {
			if (this.replacePicker.handleInput(data)) this.replacePicker = undefined;
			this.tui.requestRender();
			return;
		}
		if (this.picker) {
			if (this.picker.handleInput(data)) this.picker = undefined;
			this.tui.requestRender();
			return;
		}
		if (this.handleSuggestion(data)) return;
		if (matchesKey(data, "escape")) {
			this.dismiss();
			return;
		}

		if (matchesKey(data, "ctrl+c")) {
			if (this.conversation.isStreaming) {
				this.conversation.cancelActiveRequest();
				return;
			}
			if (this.editor.getText().length > 0) {
				this.editor.setText("");
				this.conversation.draft = "";
				this.tui.requestRender();
				return;
			}
			this.dismiss();
			return;
		}

		this.footerNotice = undefined;
		if (this.keybindings.matches(data, "app.thinking.cycle")) {
			if (!this.conversation.cycleThinking()) {
				this.footerNotice = { text: "No other reasoning levels for this model", tone: "warning" };
			}
			this.tui.requestRender();
			return;
		}
		if (this.handleModelCycle(data)) return;
		if (this.handleScroll(data)) return;
		this.editor.handleInput(data);
		this.tui.requestRender();
	}

	private handleScroll(data: string): boolean {
		const page = Math.max(1, this.lastViewportHeight - 2);
		const half = Math.max(1, Math.floor(this.lastViewportHeight / 2));
		if (this.keybindings.matches(data, "tui.altScreen.pageUp") || matchesKey(data, "pageUp")) this.scrollBy(-page);
		else if (this.keybindings.matches(data, "tui.altScreen.pageDown") || matchesKey(data, "pageDown"))
			this.scrollBy(page);
		else if (this.keybindings.matches(data, "tui.altScreen.halfPageUp")) this.scrollBy(-half);
		else if (this.keybindings.matches(data, "tui.altScreen.halfPageDown")) this.scrollBy(half);
		else return this.handleNavigation(data);
		return true;
	}

	private handleNavigation(data: string): boolean {
		if (matchesKey(data, "shift+pageUp") || matchesKey(data, "ctrl+home")) this.scrollToTop();
		else if (matchesKey(data, "shift+pageDown") || matchesKey(data, "ctrl+end")) this.scrollToBottom();
		else if (this.lineKey({ data, direction: "up" })) this.scrollBy(-3);
		else if (this.lineKey({ data, direction: "down" })) this.scrollBy(3);
		else return this.scrollWhenEmpty(data);
		return true;
	}

	private scrollWhenEmpty(data: string): boolean {
		if (this.editor.getText()) return false;
		if (matchesKey(data, "up")) this.scrollBy(-1);
		else if (matchesKey(data, "down")) this.scrollBy(1);
		else return false;
		return true;
	}

	private lineKey({ data, direction }: { data: string; direction: "up" | "down" }): boolean {
		const action = direction === "up" ? "tui.altScreen.lineUp" : "tui.altScreen.lineDown";
		return (
			this.keybindings.matches(data, action) ||
			matchesKey(data, `alt+${direction}`) ||
			matchesKey(data, `shift+${direction}`)
		);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.picker || this.replacePicker) return { handled: true };
		if (event.type === "wheel") {
			const delta = event.wheelDelta ?? 0;
			if (delta !== 0) {
				this.scrollBy(delta);
			}
			return { handled: true, render: true };
		}

		if (
			event.type === "click" &&
			event.y > this.lastEditorStartRow &&
			event.y < this.lastEditorStartRow + this.lastEditorHeight - 1
		) {
			const result = this.editor.handleMouse({
				...event,
				x: Math.max(0, event.x - 1),
				y: event.y - this.lastEditorStartRow + this.editorRowOffset,
				width: Math.max(1, event.width - 2),
				height: this.lastEditorHeight,
			});
			return result ? { ...result, focus: true } : { handled: true, focus: true };
		}

		return { handled: true, focus: true };
	}

	private getOrUpdateMarkdown(turn: SideTurn): Markdown {
		const cached = this.markdownByTurn.get(turn.id);
		if (cached?.answer === turn.answer) return cached.markdown;
		const markdown = new Markdown(terminalText(turn.answer), 0, 0, this.markdownTheme);
		this.markdownByTurn.set(turn.id, { markdown, answer: turn.answer });
		return markdown;
	}

	private computeContentKey(): string {
		const turns = this.conversation.turns;
		if (turns.length === 0) {
			return "empty";
		}
		const spinner = this.conversation.isStreaming ? this.spinnerIndex : -1;
		return `${spinner}|${turns
			.map((t) => `${t.id}:${t.status}:${t.answer.length}:${t.thinking.length}:${t.errorMessage ?? ""}`)
			.join("|")}`;
	}

	private welcomeLines(contentWidth: number): string[] {
		const lines: string[] = [];
		const snapshot = this.conversation.snapshot;
		const contextNote = !snapshot
			? "No main conversation or project context."
			: snapshot.messageCount > 0
				? `Context snapshot: ${snapshot.messageCount} ${snapshot.messageCount === 1 ? "message" : "messages"} from the main session${snapshot.truncated ? " (recent window)" : ""}.`
				: "Main session has no messages yet.";

		lines.push("");
		lines.push(
			...wrapTextWithAnsi(
				this.theme.fg(
					"text",
					"Ask a quick side question without interrupting the main agent. Type /model to choose a side model or /save to persist this chat.",
				),
				contentWidth,
			),
		);
		lines.push("");
		lines.push(...wrapTextWithAnsi(this.theme.fg("muted", contextNote), contentWidth));
		lines.push(
			...wrapTextWithAnsi(
				this.theme.fg(
					"dim",
					"Read-only (no tools). History stays out of the main chat. Esc closes and keeps this chat for /btw resume.",
				),
				contentWidth,
			),
		);
		return lines;
	}

	private assistantHeader(turn: SideTurn): string {
		const spinner = SPINNER_FRAMES[this.spinnerIndex]!;
		let assistantHeader = this.theme.bold(this.theme.fg("muted", "Assistant"));
		if (turn.status === "streaming") {
			const statusText = turn.answer
				? `${spinner} streaming`
				: turn.thinking
					? `${spinner} thinking…`
					: `${spinner} waiting…`;
			assistantHeader += ` ${this.theme.fg("accent", statusText)}`;
		} else if (turn.status === "aborted") {
			assistantHeader += ` ${this.theme.fg("warning", "(cancelled)")}`;
		} else if (turn.status === "error") {
			assistantHeader += ` ${this.theme.fg("error", "(error)")}`;
		}
		return assistantHeader;
	}

	private appendQuestion({
		lines,
		question,
		contentWidth,
	}: {
		lines: string[];
		question: string;
		contentWidth: number;
	}): void {
		lines.push(this.theme.bold(this.theme.fg("accent", "You")));
		for (const rawLine of terminalText(question).split("\n")) {
			if (!rawLine) lines.push("");
			else for (const line of wrapTextWithAnsi(this.theme.fg("text", rawLine), contentWidth)) lines.push(line);
		}
	}

	private appendTurn({
		lines,
		turn,
		contentWidth,
	}: {
		lines: string[];
		turn: SideTurn;
		contentWidth: number;
	}): void {
		this.appendQuestion({ lines, question: turn.question, contentWidth });
		lines.push("", this.assistantHeader(turn));
		if (turn.answer) {
			for (const line of this.getOrUpdateMarkdown(turn).render(contentWidth)) lines.push(line);
		}
		if (turn.status === "error" && turn.errorMessage) {
			if (turn.answer) lines.push("");
			const error = this.theme.fg("error", `Error: ${terminalText(turn.errorMessage)}`);
			for (const line of wrapTextWithAnsi(error, contentWidth)) lines.push(line);
		}
	}

	private renderTranscriptLines(contentWidth: number): string[] {
		const key = this.computeContentKey();
		if (this.cachedContentLines && this.cachedContentWidth === contentWidth && this.cachedContentKey === key) {
			return this.cachedContentLines;
		}

		const lines: string[] = [];
		const turns = this.conversation.turns;

		if (!turns.length) return this.welcomeLines(contentWidth);
		for (const turn of turns) {
			if (lines.length) lines.push("");
			this.appendTurn({ lines, turn, contentWidth });
		}

		this.cachedContentWidth = contentWidth;
		this.cachedContentKey = key;
		this.cachedContentLines = lines;
		return lines;
	}

	private renderFooterText(contentWidth: number): string {
		const focusLabel = this.focusShortcut.label;
		if (!this.focused) {
			const hint = `${focusLabel} return to side chat`;
			if (this.conversation.isStreaming) {
				const spinner = SPINNER_FRAMES[this.spinnerIndex]!;
				const raw = `${this.theme.fg("accent", `${spinner} Streaming`)}  ${this.theme.fg("dim", hint)}`;
				return truncateToWidth(raw, contentWidth, "…");
			}
			return truncateToWidth(this.theme.fg("dim", hint), contentWidth, "…");
		}
		if (this.footerNotice) {
			const color = this.footerNotice.tone === "warning" ? "warning" : "accent";
			return truncateToWidth(this.theme.fg(color, terminalText(this.footerNotice.text)), contentWidth, "…");
		}
		if (this.conversation.isStreaming) {
			const spinner = SPINNER_FRAMES[this.spinnerIndex]!;
			const prefix = `${this.theme.fg("accent", `${spinner} Streaming`)}  `;
			const fullHint = `Ctrl+C cancel · ${focusLabel} focus · Esc close`;
			const shortHint = `Ctrl+C cancel · ${focusLabel} focus`;
			const hint = visibleWidth(prefix) + visibleWidth(fullHint) <= contentWidth ? fullHint : shortHint;
			return truncateToWidth(`${prefix}${this.theme.fg("dim", hint)}`, contentWidth, "…");
		}
		const full = `Ctrl+P model · Shift+Tab reasoning · ${focusLabel} focus · Esc close`;
		const compact = `Ctrl+P model · Shift+Tab · ${focusLabel} focus · Esc close`;
		const minimal = `Ctrl+P model · ${focusLabel} focus · Esc close`;
		const text =
			visibleWidth(full) <= contentWidth ? full : visibleWidth(compact) <= contentWidth ? compact : minimal;
		return truncateToWidth(this.theme.fg("dim", text), contentWidth, "…");
	}

	private layoutEditor({ innerWidth, maxHeight }: { innerWidth: number; maxHeight: number }) {
		// Render editor first so we know its exact height (including borders).
		const rawEditorLines = this.editor.render(innerWidth);
		const editorTopBorder = rawEditorLines[0] ?? this.theme.fg("border", "─".repeat(innerWidth));
		const editorBottomBorder =
			rawEditorLines[rawEditorLines.length - 1] ?? this.theme.fg("border", "─".repeat(innerWidth));
		let editorBodyLines = rawEditorLines.slice(1, Math.max(1, rawEditorLines.length - 1));
		if (editorBodyLines.length === 0) {
			editorBodyLines = [""];
		}

		// Fixed chrome: top border (1) + editor top divider (1) + editor bottom divider (1)
		// + optional footer (1) + bottom border (1).
		const showFooter = maxHeight >= 7;
		const fixedChrome = showFooter ? 5 : 4;
		const minViewportRows = maxHeight >= 8 ? 3 : 1;
		const maxEditorBodyRows = Math.max(1, maxHeight - fixedChrome - minViewportRows);
		this.editorRowOffset = 0;
		if (editorBodyLines.length > maxEditorBodyRows) {
			const cursorIdx = editorBodyLines.findIndex(
				(line) =>
					line.includes(CURSOR_MARKER) || (FAKE_CURSOR_MARKER.length > 0 && line.includes(FAKE_CURSOR_MARKER)),
			);
			const start =
				cursorIdx >= 0
					? Math.max(0, Math.min(cursorIdx - maxEditorBodyRows + 1, editorBodyLines.length - maxEditorBodyRows))
					: 0;
			this.editorRowOffset = start;
			editorBodyLines = editorBodyLines.slice(start, start + maxEditorBodyRows);
		}

		const items = this.suggestions();
		const count = Math.min(items.length, maxEditorBodyRows - editorBodyLines.length);
		const offset = Math.max(0, this.suggestionIndex - count + 1);
		for (let i = offset; i < offset + count; i++) {
			const [command, description] = items[i]!;
			const selected = i === this.suggestionIndex;
			const label = (selected ? "› " : "  ") + command.padEnd(13) + description;
			editorBodyLines.push(this.theme.fg(selected ? "accent" : "muted", truncateToWidth(label, innerWidth, "…")));
		}
		return { editorBodyLines, editorTopBorder, editorBottomBorder, showFooter, fixedChrome };
	}

	render(width: number): string[] {
		const safeWidth = Math.max(4, Math.floor(width));
		const innerWidth = Math.max(2, safeWidth - 2);
		const padX = innerWidth >= 6 ? 1 : 0;
		const contentWidth = Math.max(1, innerWidth - padX * 2);
		const border = (str: string) => this.theme.fg(this.focused ? "borderAccent" : "borderMuted", str);

		const maxHeight = resolveMaxOverlayHeight(this.tui.terminal.rows, this.size);
		const header = buildTopBorder({
			width: safeWidth,
			theme: this.theme,
			modelLabel: this.conversation.pinnedLabel ?? this.getModelLabel(),
			thinking: this.conversation.thinkingLevel,
			fresh: this.conversation.snapshot === null,
			focused: this.focused,
			savedMeta: this.conversation.savedMeta,
			now: this.now(),
		});
		const bottom = border("╰" + "─".repeat(innerWidth) + "╯");
		if (this.replacePicker)
			return [
				header,
				...this.replacePicker.render({
					width: innerWidth,
					height: maxHeight - 2,
					theme: this.theme,
					focused: this.focused,
					focusLabel: this.focusShortcut.label,
				}),
				bottom,
			];
		if (this.picker)
			return [
				header,
				...this.picker.render({
					width: innerWidth,
					height: maxHeight - 2,
					theme: this.theme,
					focused: this.focused,
					focusLabel: this.focusShortcut.label,
				}),
				bottom,
			];

		const { editorBodyLines, editorTopBorder, editorBottomBorder, showFooter, fixedChrome } = this.layoutEditor({
			innerWidth,
			maxHeight,
		});

		const chromeRows = fixedChrome + editorBodyLines.length;
		const viewportHeight = Math.max(1, maxHeight - chromeRows);

		const contentLines = this.renderTranscriptLines(contentWidth);
		this.lastContentHeight = contentLines.length;
		this.lastViewportHeight = viewportHeight;

		const maxScrollTop = Math.max(0, contentLines.length - viewportHeight);
		if (this.followEnd) {
			this.scrollTop = maxScrollTop;
		} else {
			this.scrollTop = Math.max(0, Math.min(this.scrollTop, maxScrollTop));
		}

		const visibleContent = contentLines.slice(this.scrollTop, this.scrollTop + viewportHeight);
		const linesAbove = this.scrollTop;
		const linesBelow = Math.max(0, contentLines.length - (this.scrollTop + visibleContent.length));

		const frameContentRow = (content: string): string => {
			const padded = padRightVisible({ text: content, targetWidth: contentWidth });
			return `${border("│")}${" ".repeat(padX)}${padded}${" ".repeat(padX)}${border("│")}`;
		};

		const lines: string[] = [];
		lines.push(header);

		for (let i = 0; i < viewportHeight; i++) {
			lines.push(frameContentRow(visibleContent[i] ?? ""));
		}

		this.lastEditorStartRow = lines.length;
		this.lastEditorHeight = editorBodyLines.length + 2;

		lines.push(
			buildDividerLine({
				width: safeWidth,
				theme: this.theme,
				editorDivider: editorTopBorder,
				linesAbove,
				linesBelow,
				focused: this.focused,
			}),
		);
		for (const editorLine of editorBodyLines) {
			const visibleLine = this.focused ? editorLine : stripFakeCursor(editorLine);
			lines.push(`${border("│")}${padRightVisible({ text: visibleLine, targetWidth: innerWidth })}${border("│")}`);
		}
		if (maxHeight >= 6) {
			lines.push(
				`${border("├")}${padRightVisible({ text: editorBottomBorder, targetWidth: innerWidth })}${border("┤")}`,
			);
		}
		if (showFooter) {
			lines.push(frameContentRow(this.renderFooterText(contentWidth)));
		}
		lines.push(bottom);

		return lines;
	}

	invalidate(): void {
		this.clearContentCache();
		for (const { markdown } of this.markdownByTurn.values()) {
			markdown.invalidate();
		}
		this.editor.invalidate();
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.conversation.draft = this.editor.getExpandedText();
		this.stopSpinner();
		this.unsubscribe();
		this.markdownByTurn.clear();
		this.onDispose?.();
	}
}
