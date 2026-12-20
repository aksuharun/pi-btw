import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Component, OverlayHandle, TUI } from "@earendil-works/pi-tui";
import { getBtwCompletions, parseBtwCommand } from "./src/command.ts";
import { snapshotMainContext } from "./src/context.ts";
import { SideConversation, type SideModelClient } from "./src/conversation.ts";
import { configureLayout, loadLayout } from "./src/layout.ts";
import { overlayOptions, BtwOverlay } from "./src/overlay.ts";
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
	let activeSessionCtx: ExtensionContext | undefined;
	let currentSessionId: string | undefined;
	let currentConversation: SideConversation | undefined;
	let activeOverlay: ActiveOverlay | undefined;
	let shutDown = false;

	function detachOverlay(target: ActiveOverlay): void {
		const remove = target.removeInputListener;
		target.removeInputListener = undefined;
		remove?.();
		if (activeOverlay === target) {
			activeOverlay = undefined;
		}
	}

	function closeOverlay(): void {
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

	pi.on("session_start", (event, ctx) => {
		shutDown = false;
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

	async function handleCommand(args: string, ctx: ExtensionCommandContext, command: "/btw" | "/side"): Promise<void> {
		if (shutDown) return;
		activeSessionCtx = ctx;
		currentSessionId = ctx.sessionManager.getSessionId();

		if (ctx.mode !== "tui" || !ctx.hasUI) {
			ctx.ui.notify(`Side chat (${command}) requires interactive TUI mode.`, "warning");
			return;
		}

		const parsed = parseBtwCommand(args);
		if (parsed.action === "size" || parsed.action === "position") {
			try {
				ctx.ui.notify("Side chat: " + configureLayout(parsed.action, parsed.value, command), "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : "Cannot save side chat layout", "error");
			}
			return;
		}
		if (parsed.action === "resume" && activeOverlay?.handle) {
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
		const layout = loadLayout();

		closeOverlay();
		const conversation =
			parsed.action === "resume" && currentConversation
				? currentConversation
				: openConversation(ctx, parsed.action === "fresh");

		if ("question" in parsed && parsed.question) {
			void conversation.submit(parsed.question);
		}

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

	pi.registerCommand("btw", {
		description:
			"Open a read-only side conversation (/btw, /btw <question>, /btw fresh, /btw resume, /btw size, /btw position)",
		getArgumentCompletions,
		handler: (args, ctx) => handleCommand(args, ctx, "/btw"),
	});

	pi.registerCommand("side", {
		description: "Alias for /btw — open a read-only side conversation",
		getArgumentCompletions,
		handler: (args, ctx) => handleCommand(args, ctx, "/side"),
	});
}
