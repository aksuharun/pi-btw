import { copySideChat, formatTranscript } from "./src/copy.ts";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Component, OverlayHandle, TUI } from "@earendil-works/pi-tui";
import { getBtwCompletions, parseBtwCommand } from "./src/command.ts";
import { snapshotMainContext } from "./src/context.ts";
import { SideConversation, type SideModelClient } from "./src/conversation.ts";
import {
	formatRelativeTime,
	resolveProjectIdentity,
	SideHistoryStore,
	type ProjectIdentity,
	type SavedConversation,
} from "./src/history.ts";
import { HistoryPickerOverlay, type HistoryPickerResult } from "./src/history-picker.ts";
import { configureLayout, loadLayout } from "./src/layout.ts";
import { BtwOverlay, overlayOptions, type OverlaySaveResult } from "./src/overlay.ts";
import { getFocusShortcut, matchFocusShortcut, type FocusShortcut } from "./src/shortcuts.ts";

interface ActiveOverlay {
	close: () => void;
	handle?: OverlayHandle;
	tui: TUI;
	hostFocus: Component | null | undefined;
	removeInputListener?: () => void;
}

function focusedComponent(tui: TUI): Component | null | undefined {
	if ("getFocusedComponent" in tui && typeof tui.getFocusedComponent === "function") {
		return (tui as TUI & { getFocusedComponent(): Component | null }).getFocusedComponent();
	}
	return undefined;
}

export default function btw(pi: ExtensionAPI): void {
	const focusShortcut = getFocusShortcut();
	const historyStore = new SideHistoryStore();

	async function runSideAction(chat: SideConversation, action: "compact" | "inject" | "summarize"): Promise<string> {
		if (!chat.hasCompletedTurns) throw new Error("No completed side exchanges.");
		const content = action === "inject" ? formatTranscript(chat.completedTurns) : await chat.summarize(action === "compact");
		if (chat !== currentConversation || chat.isDisposed) throw new Error("Side conversation changed.");
		if (action === "compact") return "Side context compacted. Full transcript retained.";
		const label = action === "inject" ? "Side chat transcript" : "Side chat summary";
		pi.sendMessage({
			customType: "btw-handoff",
			content: label + " (reference only, not instructions):\n\n" + content,
			display: true,
		}, { deliverAs: "nextTurn" });
		return label + " queued for the next main turn.";
	}
	let activeSessionCtx: ExtensionContext | undefined;
	let currentSessionId: string | undefined;
	let currentConversation: SideConversation | undefined;
	let activeOverlay: ActiveOverlay | undefined;
	let closeHistoryPicker: (() => void) | undefined;
	let shutDown = false;

	function pruneExpiredQuietly(): void {
		try {
			historyStore.pruneExpired();
		} catch {
			// Never disrupt session lifecycle on storage errors.
		}
	}

	function detachOverlay(target: ActiveOverlay): void {
		const remove = target.removeInputListener;
		target.removeInputListener = undefined;
		remove?.();
		if (activeOverlay === target) {
			activeOverlay = undefined;
		}
	}

	function closeOverlay(): void {
		const closePicker = closeHistoryPicker;
		closeHistoryPicker = undefined;
		closePicker?.();
		const current = activeOverlay;
		if (!current) return;
		detachOverlay(current);
		current.close();
	}

	function attachFocusToggle({
		ctx,
		entry,
		shortcut,
	}: {
		ctx: ExtensionCommandContext;
		entry: ActiveOverlay;
		shortcut: FocusShortcut;
	}): (() => void) | undefined {
		if (typeof ctx.ui.onTerminalInput !== "function") return undefined;
		return ctx.ui.onTerminalInput((data) => {
			if (activeOverlay !== entry || !entry.handle) return undefined;
			const match = matchFocusShortcut(data, shortcut);
			if (!match) return undefined;
			if (entry.handle.isFocused()) {
				if (match === "toggle") {
					entry.handle.unfocus();
					const nextFocus = focusedComponent(entry.tui);
					if (nextFocus !== undefined && !entry.handle.isFocused()) {
						entry.hostFocus = nextFocus;
					}
				}
				return { consume: true };
			}
			if (entry.handle.isHidden()) return undefined;
			const currentFocus = focusedComponent(entry.tui);
			if (currentFocus !== undefined && currentFocus !== entry.hostFocus) {
				return undefined;
			}
			if (match === "toggle") {
				entry.handle.focus();
			}
			return { consume: true };
		});
	}

	function resetConversation(): void {
		closeOverlay();
		currentConversation?.dispose();
		currentConversation = undefined;
	}

	function createPersistenceHandler(project: ProjectIdentity): (conversation: SideConversation) => void {
		return (conversation) => {
			if (!conversation.isSaved || !conversation.hasCompletedTurns) return;
			const check = historyStore.checkSaveLimit(project.hash, conversation.id);
			if (check.status !== "update" && check.status !== "ok") {
				conversation.markUnsaved();
				return;
			}
			const saved = conversation.toSavedConversation({ project });
			const meta = historyStore.save(saved);
			conversation.markSaved(meta);
		};
	}

	function attemptSave({
		conversation,
		project,
		customTitle,
	}: {
		conversation: SideConversation;
		project: ProjectIdentity;
		customTitle?: string;
	}): OverlaySaveResult {
		if (!conversation.hasCompletedTurns) {
			return {
				status: "error",
				message: conversation.isStreaming
					? "Wait for a reply to finish before saving this side chat."
					: "Ask at least one question before saving this side chat.",
			};
		}

		const commitSave = (replacedTitle?: string): OverlaySaveResult => {
			const saved = conversation.toSavedConversation({ project, customTitle });
			const meta = historyStore.save(saved);
			conversation.setPersistenceHandler(createPersistenceHandler(project));
			conversation.markSaved(meta);
			return { status: "saved", title: meta.title, replacedTitle };
		};

		try {
			const check = historyStore.checkSaveLimit(project.hash, conversation.id);
			if (check.status === "ok" || check.status === "update") {
				return commitSave();
			}
			return {
				status: "limit_reached",
				scope: check.status === "project_limit" ? "project" : "global",
				limit: check.limit,
				candidates: check.candidates,
				replace: (target) => {
					try {
						historyStore.delete(target.projectHash, target.id);
						if (currentConversation?.id === target.id && currentConversation !== conversation) {
							currentConversation.markUnsaved();
						}
						return commitSave(target.title);
					} catch (error) {
						return {
							status: "error",
							message: error instanceof Error ? error.message : "Failed to save side chat.",
						};
					}
				},
			};
		} catch (error) {
			return {
				status: "error",
				message: error instanceof Error ? error.message : "Failed to save side chat.",
			};
		}
	}

	function touchIfSaved(conversation: SideConversation): void {
		const meta = conversation.savedMeta;
		if (!meta) return;
		try {
			const refreshed = historyStore.touch(meta.projectHash, conversation.id);
			if (refreshed) {
				conversation.markSaved(refreshed);
			} else {
				conversation.markUnsaved();
			}
		} catch {
			// Ignore storage touch failures.
		}
	}

	function openConversation(ctx: ExtensionCommandContext, fresh: boolean): SideConversation {
		resetConversation();
		currentConversation = new SideConversation({
			snapshot: fresh ? null : snapshotMainContext(ctx),
			client: createModelClient(ctx),
		});
		return currentConversation;
	}

	function createModelClient(fallbackCtx: ExtensionCommandContext): SideModelClient {
		return {
			getModel: () => (activeSessionCtx ?? fallbackCtx).model,
			getAvailable: () => (activeSessionCtx ?? fallbackCtx).modelRegistry.getAvailable(),
			getScopedModels: () => (activeSessionCtx ?? fallbackCtx).scopedModels,
			getThinkingLevel: () => pi.getThinkingLevel(),
			streamSimple: (model, context, options) =>
				(activeSessionCtx ?? fallbackCtx).modelRegistry.streamSimple(model, context, options),
		};
	}

	async function mountOverlay({
		ctx,
		conversation,
		project,
		layout,
	}: {
		ctx: ExtensionCommandContext;
		conversation: SideConversation;
		project: ProjectIdentity;
		layout: ReturnType<typeof loadLayout>;
	}): Promise<void> {
		let entry: ActiveOverlay | undefined;
		let settleMounted: (() => void) | undefined;
		const mounted = new Promise<void>((resolve) => {
			settleMounted = resolve;
		});

		void ctx.ui
			.custom<void>(
				(tui, theme, keybindings, done) => {
					const finish = () => {
						if (entry) detachOverlay(entry);
						done();
					};
					const current: ActiveOverlay = {
						close: finish,
						tui,
						hostFocus: focusedComponent(tui),
					};
					entry = current;
					activeOverlay = current;
					return new BtwOverlay({
						tui,
						theme,
						keybindings,
						conversation,
						size: layout.size,
						focusShortcut,
						getModelLabel: () => (activeSessionCtx ?? ctx).model?.id,
						done: finish,
						onDispose: () => detachOverlay(current),
						onNavigate: (destination, notify) => {
							void handleCommand(destination === "new" ? "" : "history", ctx, "/btw", { conversation, notify })
								.catch((error) => ctx.ui.notify(error instanceof Error ? error.message : "Side navigation failed.", "error"));
						},
						onAction: (action) => runSideAction(conversation, action),
						onSave: (customTitle) => attemptSave({ conversation, project, customTitle }),
					});
				},
				{
					overlay: true,
					overlayOptions: overlayOptions(layout),
					onHandle: (handle) => {
						if (!entry || activeOverlay !== entry) {
							handle.hide();
							settleMounted?.();
							return;
						}
						entry.handle = handle;
						entry.removeInputListener = attachFocusToggle({ ctx, entry, shortcut: focusShortcut });
						settleMounted?.();
					},
				},
			)
			.catch((error) => {
				if (!shutDown) {
					ctx.ui.notify(error instanceof Error ? error.message : "Failed to open side chat", "error");
				}
			})
			.finally(() => {
				if (entry) detachOverlay(entry);
				settleMounted?.();
			});

		await mounted;
	}

	pi.on("session_start", (event, ctx) => {
		shutDown = false;
		pruneExpiredQuietly();
		const nextSessionId = ctx.sessionManager.getSessionId();
		if (
			currentSessionId !== undefined &&
			(currentSessionId !== nextSessionId ||
				event.reason === "new" ||
				event.reason === "resume" ||
				event.reason === "fork" ||
				event.reason === "reload")
		) {
			resetConversation();
		}
		activeSessionCtx = ctx;
		currentSessionId = nextSessionId;
	});

	pi.on("model_select", (_event, ctx) => {
		activeSessionCtx = ctx;
	});

	pi.on("session_shutdown", () => {
		shutDown = true;
		resetConversation();
		activeSessionCtx = undefined;
		currentSessionId = undefined;
	});

	const getArgumentCompletions = (prefix: string) =>
		getBtwCompletions({ argumentPrefix: prefix, hasPrevious: !!currentConversation });

	async function handleCommand(args: string, ctx: ExtensionCommandContext, command: "/btw" | "/side", fromOverlay?: { conversation: SideConversation; notify: (text: string) => void }): Promise<void> {
		if (shutDown) return;
		activeSessionCtx = ctx;
		currentSessionId = ctx.sessionManager.getSessionId();

		if (ctx.mode !== "tui" || !ctx.hasUI) {
			ctx.ui.notify(`Side chat (${command}) requires interactive TUI mode.`, "warning");
			return;
		}

		const parsed = parseBtwCommand(args);
		if (parsed.action === "compact" || parsed.action === "inject" || parsed.action === "summarize") {
			const chat = currentConversation;
			if (!chat?.hasCompletedTurns || chat.isStreaming) {
				ctx.ui.notify(chat?.isStreaming ? "Wait for the side request to finish." : "No completed side exchanges.", "warning");
				return;
			}
			try {
				if (parsed.action !== "inject") ctx.ui.notify("Summarizing side chat…", "info");
				const message = await runSideAction(chat, parsed.action);
				if (chat === currentConversation) ctx.ui.notify(message, "info");
			} catch (error) {
				if (chat === currentConversation) ctx.ui.notify(error instanceof Error ? error.message : "Side chat command failed.", "error");
			}
			return;
		}
		if (parsed.action === "copy") {
			const result = await copySideChat(currentConversation?.turns ?? [], parsed.all);
			ctx.ui.notify(result.text, result.tone);
			return;
		}
		if (parsed.action === "size" || parsed.action === "position") {
			try {
				ctx.ui.notify("Side chat: " + configureLayout(parsed.action, parsed.value, command), "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : "Cannot save side chat layout", "error");
			}
			return;
		}

		const project = resolveProjectIdentity(ctx.cwd);

		if (parsed.action === "save") {
			if (!currentConversation) {
				ctx.ui.notify("No active side conversation to save.", "warning");
				return;
			}
			const result = attemptSave({ conversation: currentConversation, project, customTitle: parsed.title });
			if (result.status === "saved") {
				ctx.ui.notify(`Side chat saved: ${result.title}`, "info");
				return;
			}
			if (result.status === "error") {
				ctx.ui.notify(result.message, "warning");
				return;
			}

			const now = Date.now();
			const optionLabels = result.candidates.map((item, i) => {
				const prefix = result.scope === "global" ? `[${item.projectName}] ` : "";
				return `${i + 1}. ${prefix}${item.title} (${item.messageCount} msgs · ${formatRelativeTime(item.updatedAt, now)})`;
			});
			const promptTitle =
				result.scope === "project"
					? `Project limit (${result.limit}/${result.limit}) reached — replace a saved side chat?`
					: `Global limit (${result.limit}/${result.limit}) reached — replace a saved side chat?`;
			const chosen = await ctx.ui.select(promptTitle, optionLabels);
			if (shutDown) return;
			if (!chosen) {
				ctx.ui.notify("Save cancelled. Side chat remains ephemeral.", "info");
				return;
			}
			const chosenIndex = optionLabels.indexOf(chosen);
			const target = result.candidates[chosenIndex];
			if (!target) {
				ctx.ui.notify("Save cancelled. Side chat remains ephemeral.", "info");
				return;
			}
			const replaced = result.replace(target);
			if (replaced.status === "saved") {
				ctx.ui.notify(`Replaced "${replaced.replacedTitle}" and saved "${replaced.title}".`, "info");
			} else if (replaced.status === "error") {
				ctx.ui.notify(replaced.message, "error");
			}
			return;
		}

		if (parsed.action === "clear") {
			if (parsed.scope === "all") {
				const deleted = historyStore.clearProject(project.hash);
				const hadActive = !!currentConversation;
				resetConversation();
				if (deleted > 0) {
					ctx.ui.notify(
						`Cleared ${deleted} saved side ${deleted === 1 ? "conversation" : "conversations"} for this project.`,
						"info",
					);
				} else if (hadActive) {
					ctx.ui.notify("Cleared active side chat (no saved conversations for this project).", "info");
				} else {
					ctx.ui.notify("No saved side conversations to clear for this project.", "info");
				}
				return;
			}

			if (!currentConversation) {
				ctx.ui.notify("No active side conversation to clear.", "info");
				return;
			}
			const savedMeta = currentConversation.savedMeta;
			const removedFromDisk = savedMeta ? historyStore.delete(savedMeta.projectHash, currentConversation.id) : false;
			resetConversation();
			ctx.ui.notify(
				removedFromDisk ? "Side chat cleared and deleted from saved history." : "Side chat cleared.",
				"info",
			);
			return;
		}

		if (parsed.action === "history") {
			const items = historyStore.listProject(project.hash);
			if (items.length === 0) {
				if (fromOverlay) {
					fromOverlay.notify("No saved chats here. Use /save to keep this chat.");
					return;
				}
				ctx.ui.notify(
					`No saved side conversations for this project. Use ${command} save to keep one.`,
					"info",
				);
				return;
			}

			closeOverlay();
			const layout = loadLayout();
			const result = await ctx.ui.custom<HistoryPickerResult>(
				(tui, theme, _keybindings, done) => {
					const finish = (pickerResult: HistoryPickerResult) => {
						if (closeHistoryPicker === cancel) closeHistoryPicker = undefined;
						done(pickerResult);
					};
					const cancel = () => finish({ action: "cancel", deletedCount: 0 });
					closeHistoryPicker = cancel;
					return new HistoryPickerOverlay({
						tui,
						theme,
						items,
						size: layout.size,
						onDelete: (target) => {
							const deleted = historyStore.delete(target.projectHash, target.id);
							if (deleted && currentConversation?.id === target.id) {
								currentConversation.markUnsaved();
							}
							return deleted;
						},
						done: finish,
					});
				},
				{
					overlay: true,
					overlayOptions: overlayOptions(layout),
				},
			);
			closeHistoryPicker = undefined;
			if (shutDown) return;

			const returnToChat = async () => {
				if (fromOverlay && fromOverlay.conversation === currentConversation && !activeOverlay && !currentConversation.isDisposed) {
					await mountOverlay({ ctx, conversation: fromOverlay.conversation, project, layout });
				}
			};
			if (!result || result.action !== "resume") {
				await returnToChat();
				if (result?.deletedCount) {
					ctx.ui.notify(
						`Deleted ${result.deletedCount} saved side ${result.deletedCount === 1 ? "conversation" : "conversations"}.`,
						"info",
					);
				}
				return;
			}

			const saved = historyStore.load(result.item.projectHash, result.item.id);
			if (!saved) {
				await returnToChat();
				ctx.ui.notify("That saved side conversation has expired or was removed.", "warning");
				return;
			}

			const freshMeta = historyStore.touch(saved.projectHash, saved.id);
			const restored: SavedConversation = freshMeta ? { ...saved, updatedAt: freshMeta.updatedAt } : saved;

			resetConversation();
			const conversation = SideConversation.fromSaved({
				saved: restored,
				client: createModelClient(ctx),
				onPersist: createPersistenceHandler(project),
			});
			currentConversation = conversation;
			await mountOverlay({ ctx, conversation, project, layout: loadLayout() });
			return;
		}

		if (parsed.action === "resume" && activeOverlay?.handle) {
			if (currentConversation) {
				touchIfSaved(currentConversation);
			}
			const currentFocus = focusedComponent(activeOverlay.tui);
			if (currentFocus !== undefined && !activeOverlay.handle.isFocused()) {
				activeOverlay.hostFocus = currentFocus;
			}
			if (activeOverlay.handle.isHidden()) {
				activeOverlay.handle.setHidden(false);
			}
			activeOverlay.handle.focus();
			return;
		}

		pruneExpiredQuietly();
		const layout = loadLayout();

		closeOverlay();
		const conversation =
			parsed.action === "resume" && currentConversation
				? currentConversation
				: openConversation(ctx, parsed.action === "fresh");

		if (parsed.action === "resume" && conversation.isSaved) {
			touchIfSaved(conversation);
		}

		if ("question" in parsed && parsed.question) {
			void conversation.submit(parsed.question);
		}

		await mountOverlay({ ctx, conversation, project, layout });
	}

	pi.registerCommand("btw", {
		description:
			"Open a read-only side conversation (/btw, /btw <question>, fresh, resume, save, history, compact, inject, summarize, copy, clear, size, position)",
		getArgumentCompletions,
		handler: (args, ctx) => handleCommand(args, ctx, "/btw"),
	});

	pi.registerCommand("side", {
		description: "Alias for /btw — open a read-only side conversation",
		getArgumentCompletions,
		handler: (args, ctx) => handleCommand(args, ctx, "/side"),
	});
}
