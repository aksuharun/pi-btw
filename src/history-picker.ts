import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type Focusable,
	matchesKey,
	sliceByColumn,
	stripTerminalSequences,
	truncateToWidth,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
} from "@earendil-works/pi-tui";
import {
	formatRelativeTime,
	formatTimeRemaining,
	PROJECT_SAVED_LIMIT,
	type SavedConversationSummary,
} from "./history.ts";
import { presets, type OverlaySize } from "./layout.ts";
import { resolveMaxOverlayHeight } from "./overlay.ts";

function sanitizeTerminalText(text: string): string {
	return stripTerminalSequences(text)
		.replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function padRightVisible(text: string, targetWidth: number): string {
	const current = visibleWidth(text);
	if (current === targetWidth) return text;
	if (current > targetWidth) {
		const clipped = sliceByColumn(text, 0, targetWidth, true);
		return clipped + " ".repeat(Math.max(0, targetWidth - visibleWidth(clipped)));
	}
	return text + " ".repeat(targetWidth - current);
}

export type HistoryPickerResult =
	| { action: "resume"; item: SavedConversationSummary }
	| { action: "cancel"; deletedCount: number };

export interface HistoryPickerOptions {
	tui: TUI;
	theme: Theme;
	items: SavedConversationSummary[];
	size?: OverlaySize;
	now?: () => number;
	onDelete: (item: SavedConversationSummary) => boolean;
	done: (result: HistoryPickerResult) => void;
}

export class HistoryPickerOverlay implements Component, Focusable {
	readonly capturesViewportInput = true;

	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly size: OverlaySize;
	private readonly now: () => number;
	private readonly onDelete: (item: SavedConversationSummary) => boolean;
	private readonly done: (result: HistoryPickerResult) => void;

	private items: SavedConversationSummary[];
	private index = 0;
	private deletedCount = 0;
	private _focused = false;
	private finished = false;

	constructor(options: HistoryPickerOptions) {
		this.tui = options.tui;
		this.theme = options.theme;
		this.size = options.size ?? presets.medium;
		this.now = options.now ?? (() => Date.now());
		this.onDelete = options.onDelete;
		this.done = options.done;
		this.items = [...options.items];
	}

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		if (this._focused === value) return;
		this._focused = value;
		this.tui.requestRender();
	}

	private finish(result: HistoryPickerResult): void {
		if (this.finished) return;
		this.finished = true;
		this.done(result);
	}

	handleInput(data: string): void {
		if (this.finished) return;
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.finish({ action: "cancel", deletedCount: this.deletedCount });
			return;
		}
		if (!this.items.length) {
			this.finish({ action: "cancel", deletedCount: this.deletedCount });
			return;
		}
		if (matchesKey(data, "up")) {
			this.index = Math.max(0, this.index - 1);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "down")) {
			this.index = Math.min(this.items.length - 1, this.index + 1);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "enter")) {
			const selected = this.items[this.index];
			if (selected) {
				this.finish({ action: "resume", item: selected });
			}
			return;
		}
		if (matchesKey(data, "delete") || matchesKey(data, "backspace")) {
			const target = this.items[this.index];
			if (!target) return;
			if (this.onDelete(target)) {
				this.deletedCount++;
				this.items.splice(this.index, 1);
				if (this.items.length === 0) {
					this.finish({ action: "cancel", deletedCount: this.deletedCount });
					return;
				}
				this.index = Math.min(this.index, this.items.length - 1);
				this.tui.requestRender();
			}
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel" && this.items.length > 0) {
			const delta = event.wheelDelta ?? 0;
			if (delta < 0) this.index = Math.max(0, this.index - 1);
			else if (delta > 0) this.index = Math.min(this.items.length - 1, this.index + 1);
			return { handled: true, render: true };
		}
		return { handled: true, focus: true };
	}

	private buildHeader(width: number): string {
		const border = (str: string) => this.theme.fg(this._focused ? "borderAccent" : "borderMuted", str);
		const innerWidth = Math.max(0, width - 2);
		if (innerWidth === 0) return border("╭╮").slice(0, width);

		const title = ` ${this.theme.bold(this.theme.fg("accent", "Side conversations"))} `;
		const badge = this.theme.fg("dim", ` ${this.items.length}/${PROJECT_SAVED_LIMIT} saved `);
		const titleWidth = visibleWidth(title);
		const badgeWidth = visibleWidth(badge);

		if (titleWidth + badgeWidth + 3 <= innerWidth) {
			const middle = innerWidth - 1 - titleWidth - badgeWidth - 1;
			return `${border("╭─")}${title}${border("─".repeat(middle))}${badge}${border("─╮")}`;
		}
		if (titleWidth + 2 <= innerWidth) {
			const rest = innerWidth - 1 - titleWidth;
			return `${border("╭─")}${title}${border("─".repeat(rest))}${border("╮")}`;
		}
		const compact = truncateToWidth(title, innerWidth, "…");
		return `${border("╭")}${compact}${border("─".repeat(Math.max(0, innerWidth - visibleWidth(compact))))}${border("╮")}`;
	}

	private renderFooter(contentWidth: number): string {
		const full = "↑↓ Navigate   Enter Resume   Del Delete   Esc Cancel";
		const compact = "↑↓ Move · Enter Resume · Del Delete · Esc";
		const minimal = "↑↓ · Enter · Del · Esc";
		const text =
			visibleWidth(full) <= contentWidth ? full : visibleWidth(compact) <= contentWidth ? compact : minimal;
		return truncateToWidth(this.theme.fg("dim", text), contentWidth, "…");
	}

	render(width: number): string[] {
		const safeWidth = Math.max(4, Math.floor(width));
		const innerWidth = Math.max(2, safeWidth - 2);
		const padX = innerWidth >= 6 ? 1 : 0;
		const contentWidth = Math.max(1, innerWidth - padX * 2);
		const border = (str: string) => this.theme.fg(this._focused ? "borderAccent" : "borderMuted", str);
		const frameRow = (content: string) =>
			`${border("│")}${" ".repeat(padX)}${padRightVisible(content, contentWidth)}${" ".repeat(padX)}${border("│")}`;

		const maxHeight = resolveMaxOverlayHeight(this.tui.terminal.rows, this.size);
		const header = this.buildHeader(safeWidth);
		const bottom = border("╰" + "─".repeat(innerWidth) + "╯");
		const showFooter = maxHeight >= 5;
		const bodyHeight = Math.max(1, maxHeight - (showFooter ? 3 : 2));

		const currentNow = this.now();
		const blocks: string[][] = this.items.map((item, i) => {
			const selected = i === this.index;
			const pointer = selected ? this.theme.fg("accent", "❯ ") : "  ";
			const age = formatRelativeTime(item.updatedAt, currentNow);
			const ageStyled = this.theme.fg("muted", age);
			const ageWidth = visibleWidth(age);
			const titleText = sanitizeTerminalText(item.title) || "Saved side chat";

			let line1: string;
			if (contentWidth >= ageWidth + 8) {
				const maxTitleWidth = Math.max(1, contentWidth - 2 - ageWidth - 2);
				const truncatedTitle = truncateToWidth(titleText, maxTitleWidth, "…");
				const styledTitle = selected ? this.theme.bold(this.theme.fg("accent", truncatedTitle)) : this.theme.fg("text", truncatedTitle);
				const gap = Math.max(1, contentWidth - 2 - visibleWidth(truncatedTitle) - ageWidth);
				line1 = `${pointer}${styledTitle}${" ".repeat(gap)}${ageStyled}`;
			} else {
				const truncatedTitle = truncateToWidth(titleText, Math.max(1, contentWidth - 2), "…");
				const styledTitle = selected ? this.theme.bold(this.theme.fg("accent", truncatedTitle)) : this.theme.fg("text", truncatedTitle);
				line1 = `${pointer}${styledTitle}`;
			}

			const metaParts = [`${item.messageCount} messages`];
			if (item.modelLabel) metaParts.push(sanitizeTerminalText(item.modelLabel));
			if (item.fresh) metaParts.push("fresh");
			metaParts.push(`expires in ${formatTimeRemaining(item.expiresAt, currentNow)}`);
			const line2 = truncateToWidth(`  ${this.theme.fg("muted", metaParts.join(" · "))}`, contentWidth, "…");
			return [line1, line2];
		});

		const bodyLines: string[] = [];
		const rowsPerItem = bodyHeight >= this.items.length * 3 + 1 ? 3 : 2;
		const visibleCount = Math.max(1, Math.floor((bodyHeight - (rowsPerItem === 3 ? 1 : 0)) / rowsPerItem));
		const start = Math.max(0, Math.min(this.index - visibleCount + 1, Math.max(0, this.items.length - visibleCount)));
		const end = Math.min(this.items.length, start + visibleCount);

		if (rowsPerItem === 3) bodyLines.push("");
		for (let i = start; i < end; i++) {
			bodyLines.push(...blocks[i]!);
			if (rowsPerItem === 3) bodyLines.push("");
		}

		const lines = [header];
		for (let i = 0; i < Math.min(bodyLines.length, bodyHeight); i++) {
			lines.push(frameRow(bodyLines[i]!));
		}
		if (showFooter) {
			lines.push(frameRow(this.renderFooter(contentWidth)));
		}
		lines.push(bottom);
		return lines;
	}

	invalidate(): void {
		// Stateless rendering per frame.
	}
}
