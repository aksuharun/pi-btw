import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getBtwCompletions, parseBtwCommand } from "./src/command.ts";
import { snapshotMainContext } from "./src/context.ts";
import { SideConversation, type SideModelClient } from "./src/conversation.ts";
import { configureLayout, loadLayout } from "./src/layout.ts";
import { overlayOptions, BtwOverlay } from "./src/overlay.ts";

export default function btw(pi: ExtensionAPI): void {
	let activeSessionCtx: ExtensionContext | undefined;
	let currentSessionId: string | undefined;
	let currentConversation: SideConversation | undefined;
	let closeActiveOverlay: (() => void) | undefined;
	let shutDown = false;

	function closeOverlay(): void {
		const close = closeActiveOverlay;
		closeActiveOverlay = undefined;
		close?.();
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

	pi.registerCommand("btw", {
		description:
			"Open a read-only side conversation (/btw, /btw <question>, /btw fresh, /btw resume, /btw size, /btw position)",
		getArgumentCompletions: (prefix) =>
			getBtwCompletions({ argumentPrefix: prefix, hasPrevious: !!currentConversation }),
		async handler(args, ctx) {
			if (shutDown) return;
			activeSessionCtx = ctx;
			currentSessionId = ctx.sessionManager.getSessionId();

			if (ctx.mode !== "tui" || !ctx.hasUI) {
				ctx.ui.notify("Side chat (/btw) requires interactive TUI mode.", "warning");
				return;
			}

			const parsed = parseBtwCommand(args);
			if (parsed.action === "size" || parsed.action === "position") {
				try {
					ctx.ui.notify("Side chat: " + configureLayout(parsed.action, parsed.value), "info");
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : "Cannot save side chat layout", "error");
				}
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

			await ctx.ui.custom<void>(
				(tui, theme, keybindings, done) => {
					const finish = () => {
						if (closeActiveOverlay === finish) {
							closeActiveOverlay = undefined;
						}
						done();
					};
					closeActiveOverlay = finish;
					return new BtwOverlay({
						tui,
						theme,
						keybindings,
						conversation,
						size: layout.size,
						getModelLabel: () => (activeSessionCtx ?? ctx).model?.id,
						done: finish,
					});
				},
				{
					overlay: true,
					overlayOptions: overlayOptions(layout),
				},
			);
		},
	});
}
