import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test, type TestContext } from "node:test";
import {
	createAssistantMessageEventStream,
	contentText,
	registerSessionResourceCleanup,
	getCurrentSystemPrompt,
	getCurrentTools,
	type Api,
	type AssistantMessage,
	type Context,
	type Model,
	type ModelsSimpleStreamOptions,
	type Provider,
	type StreamOptions,
	type Usage,
} from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	SessionManager,
	type ExtensionUIContext,
	type KeybindingsManager,
	type TerminalInputHandler,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER,
	KeybindingsManager as TuiKeybindingsManager,
	TUI_KEYBINDINGS,
	renderFakeCursor,
	stripTerminalSequences,
	visibleWidth,
	type Component,
	type OverlayHandle,
	type OverlayOptions,
	type TUI,
} from "@earendil-works/pi-tui";
import { positions, parsePosition, parseSize, presets } from "../src/layout.ts";
import { getBtwCompletions, parseBtwCommand } from "../src/command.ts";
import { buildSideRequestContext, snapshotMainContext, type MainContextSnapshot } from "../src/context.ts";
import { SideConversation, type SideModelClient } from "../src/conversation.ts";
import { BtwOverlay, resolveMaxOverlayHeight } from "../src/overlay.ts";
import { getFocusShortcut, matchFocusShortcut } from "../src/shortcuts.ts";

const tempDir = mkdtempSync(join(tmpdir(), "pi-btw-test-"));
after(() => rmSync(tempDir, { recursive: true, force: true }));

const ZERO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function makeModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
	return {
		id: "test-model",
		name: "Test Model",
		api: "openai-responses",
		provider: "test-provider",
		baseUrl: "https://example.invalid",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 64_000,
		maxTokens: 4_096,
		...overrides,
	};
}

function makeAssistantMessage({
	text,
	...overrides
}: { text: string } & Partial<AssistantMessage>): AssistantMessage {
	return {
		role: "assistant",
		api: "openai-responses",
		provider: "test-provider",
		model: "test-model",
		content: text ? [{ type: "text", text }] : [],
		usage: ZERO_USAGE,
		stopReason: "stop",
		timestamp: Date.now(),
		...overrides,
	};
}

function createMockTheme(): Theme {
	const identity = (text: string) => text;
	return {
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
		bold: identity,
		italic: identity,
		underline: identity,
		inverse: identity,
		strikethrough: identity,
	} as unknown as Theme;
}

function createMockTui({ columns = 80, rows = 30 } = {}) {
	let renderCount = 0;
	const tui = {
		terminal: { columns, rows },
		requestRender: () => {
			renderCount++;
		},
	} as unknown as TUI;
	return { tui, getRenderCount: () => renderCount };
}

function createMockKeybindings(): KeybindingsManager {
	const tuiKb = new TuiKeybindingsManager({
		...TUI_KEYBINDINGS,
		"app.thinking.cycle": { defaultKeys: "shift+tab" },
		"app.model.cycleForward": { defaultKeys: "ctrl+p" },
		"app.model.cycleBackward": { defaultKeys: "shift+ctrl+p" },
	});
	return { matches: (data: string, action: string) => tuiKb.matches(data, action as never) } as KeybindingsManager;
}

function deferred<T = void>() {
	let resolveFn!: (value: T | PromiseLike<T>) => void;
	let rejectFn!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolveFn = res;
		rejectFn = rej;
	});
	return { promise, resolve: resolveFn, reject: rejectFn };
}

async function waitFor(predicate: () => boolean): Promise<void> {
	const timeoutMs = 2000;
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) {
			throw new Error("Timed out waiting for condition");
		}
		await new Promise((r) => setTimeout(r, 10));
	}
}

// ============================================================================
// 1. Command parsing & completions
// ============================================================================

const blankSnapshot: MainContextSnapshot = {
	cwd: "/repo",
	transcript: "",
	projectContext: "",
	messageCount: 0,
	truncated: false,
	capturedAt: 0,
};

test("incomplete and interrupted responses are not replayed; model provenance survives changes", async () => {
	let model = makeModel();
	const requests: Context[] = [];
	const reasons = ["length", "toolUse", "deferred", "exhausted", "stop", "stop"] as const;
	const conv = new SideConversation({
		snapshot: blankSnapshot,
		client: {
			getModel: () => model,
			getThinkingLevel: () => undefined,
			streamSimple: (_, context) => {
				const reason = reasons[requests.length]!;
				requests.push(context);
				const stream = createAssistantMessageEventStream();
				if (reason !== "exhausted")
					stream.push({
						type: "done",
						reason,
						message: makeAssistantMessage({ text: "reply", stopReason: reason }),
					});
				stream.end();
				return stream;
			},
		},
	});
	for (const reason of reasons.slice(0, 4)) {
		const turn = await conv.submit(reason);
		assert.equal(turn?.status, "error");
		assert.ok(turn?.errorMessage);
	}
	await conv.submit("valid");
	assert.equal(requests[4]!.messages.length, 1);
	model = makeModel({ id: "different", provider: "different-provider" });
	await conv.submit("follow-up");
	const previous = requests[5]!.messages[1]!;
	assert.equal(previous.role, "assistant");
	assert.equal(previous.model, "test-model");
	assert.equal(previous.provider, "test-provider");
});

test("setup exceptions release the request; disposal cleans up only its own session once", async (t) => {
	const ids: Array<string | undefined> = [];
	t.after(registerSessionResourceCleanup((id) => ids.push(id)));
	const conv = new SideConversation({
		snapshot: blankSnapshot,
		client: {
			getModel: () => makeModel(),
			getThinkingLevel: () => {
				throw new Error("cannot read thinking level");
			},
			streamSimple: () => {
				throw new Error("unexpected request");
			},
		},
	});
	for (const prompt of ["ask", "retry"]) {
		assert.equal((await conv.submit(prompt))?.errorMessage, "cannot read thinking level");
		assert.equal(conv.isStreaming, false);
	}
	assert.deepEqual(ids, []);
	conv.dispose();
	conv.dispose();
	assert.deepEqual(ids, [conv.id]);
});

test("small models budget project, main and side data together and reject oversized questions", () => {
	const model = makeModel({ contextWindow: 8192 });
	const payload = "界".repeat(10000);
	const request = {
		snapshot: { ...blankSnapshot, projectContext: payload, transcript: payload + "recent" },
		priorTurns: [
			{
				id: 1,
				question: payload,
				answer: "reply",
				status: "complete" as const,
				timestamp: 1,
				thinking: "",
				source: makeAssistantMessage({ text: "reply" }),
			},
		],
		model,
		timestamp: 2,
		question: "question",
	};
	const ctx = buildSideRequestContext(request);
	assert.equal(ctx.messages.length, 1);
	const text = contentText(ctx.messages[0]!.content);
	assert.match(text, /recent/);
	assert.ok(Buffer.byteLength(text + ctx.systemPrompt) < 3072);
	assert.throws(
		() => buildSideRequestContext({ ...request, model: makeModel({ contextWindow: 4096 }) }),
		/larger-context/,
	);
	assert.throws(() => buildSideRequestContext({ ...request, question: payload }), /Shorten/);
});

test("untrusted question, model, reply and error cannot inject terminal controls", async () => {
	const unsafe = "visible\x1b]52;c;YWJj\x07\x1b[2J\x9b31m";
	const conv = new SideConversation({
		snapshot: blankSnapshot,
		client: {
			getModel: () => makeModel(),
			getThinkingLevel: () => undefined,
			streamSimple: () => {
				const stream = createAssistantMessageEventStream();
				stream.push({
					type: "error",
					reason: "error",
					error: makeAssistantMessage({ text: unsafe, stopReason: "error", errorMessage: unsafe }),
				});
				return stream;
			},
		},
	});
	await conv.submit(unsafe);
	const overlay = new BtwOverlay({
		tui: createMockTui().tui,
		theme: createMockTheme(),
		keybindings: createMockKeybindings(),
		conversation: conv,
		getModelLabel: () => unsafe,
		done: () => {},
	});
	const raw = overlay
		.render(80)
		.join("\n")
		.replace(/\x1b_pi:\/?fc\x07/g, "");
	assert.match(raw, /Error: visible/);
	assert.doesNotMatch(raw, /\x1b\]52|\x07|\x1b\[2J|\x9b/);
	overlay.dispose();
});

test("oversized multiline submissions render an actionable error without overflowing the call stack", async () => {
	const conv = new SideConversation({
		snapshot: blankSnapshot,
		client: {
			getModel: () => makeModel(),
			getThinkingLevel: () => undefined,
			streamSimple: () => {
				throw new Error("oversized input reached provider");
			},
		},
	});
	const overlay = new BtwOverlay({
		tui: createMockTui().tui,
		theme: createMockTheme(),
		keybindings: createMockKeybindings(),
		conversation: conv,
		getModelLabel: () => undefined,
		done: () => {},
	});
	const result = await conv.submit("x\n".repeat(200_000));
	assert.equal(result?.status, "error");
	const frame = overlay.render(80).join("\n");
	assert.match(frame, /Failed question shortened/);
	assert.match(frame, /Shorten/);
	overlay.dispose();
	conv.dispose();
});

test("project context failure is not silently ignored", () => {
	assert.throws(
		() =>
			snapshotMainContext({
				cwd: "/repo",
				model: makeModel(),
				sessionManager: SessionManager.inMemory(),
				getSystemPromptOptions: () => {
					throw new Error("cannot load project");
				},
			}),
		/cannot load project/,
	);
});

test("parseBtwCommand handles empty, resume, and questions", () => {
	assert.deepEqual(parseBtwCommand(""), { action: "new" });
	assert.deepEqual(parseBtwCommand("   \t  "), { action: "new" });
	assert.deepEqual(parseBtwCommand("resume"), { action: "resume" });
	assert.deepEqual(parseBtwCommand("  resume  "), { action: "resume" });
	assert.deepEqual(parseBtwCommand("Why are we using JWT?"), {
		action: "new",
		question: "Why are we using JWT?",
	});
	// Questions that start with the word "resume" are still questions, not subcommand invocations.
	assert.deepEqual(parseBtwCommand("resume why did the build fail?"), {
		action: "new",
		question: "resume why did the build fail?",
	});
});

test("getBtwCompletions suggests resume only for single-token prefixes", () => {
	const withPrev = getBtwCompletions({ argumentPrefix: "re", hasPrevious: true });
	assert.equal(withPrev?.length, 1);
	assert.equal(withPrev?.[0]?.value, "resume");
	assert.match(withPrev?.[0]?.description ?? "", /Reopen/);

	const withoutPrev = getBtwCompletions({ argumentPrefix: "", hasPrevious: false });
	assert.deepEqual(
		withoutPrev?.map((c) => c.value),
		["resume", "fresh", "size", "position"],
	);
	assert.deepEqual(
		getBtwCompletions({ argumentPrefix: "size m", hasPrevious: false })?.map((c) => c.value),
		["size medium"],
	);
	assert.equal(
		getBtwCompletions({ argumentPrefix: "position top-r", hasPrevious: true })?.[0]?.value,
		"position top-right",
	);
	assert.match(withoutPrev?.[0]?.description ?? "", /no previous chat/);

	assert.equal(getBtwCompletions({ argumentPrefix: "why", hasPrevious: true }), null);
	assert.equal(getBtwCompletions({ argumentPrefix: "resume ", hasPrevious: true }), null);
});

// ============================================================================
// 2. Context snapshotting & request construction
// ============================================================================

test("snapshotMainContext captures main history, truncates large payloads, and excludes system prompts", () => {
	const sm = SessionManager.inMemory("/repo/app");
	sm.appendMessage({
		role: "system",
		content: "INTERNAL MAIN TOOLS PROMPT",
		timestamp: 1,
	});
	sm.appendMessage({
		role: "user",
		content: "Why are we using JWT?",
		timestamp: 2,
	});
	sm.appendMessage({
		role: "assistant",
		api: "openai-responses",
		provider: "test-provider",
		model: "test-model",
		content: [
			{ type: "thinking", thinking: "private chain of thought" },
			{ type: "text", text: "Let me check auth.ts." },
			{
				type: "toolCall",
				id: "call_1",
				name: "write",
				arguments: { path: "auth.ts", content: "x".repeat(500) },
			},
		],
		usage: ZERO_USAGE,
		stopReason: "toolUse",
		timestamp: 3,
	});
	sm.appendMessage({
		role: "toolResult",
		toolCallId: "call_1",
		toolName: "write",
		content: [{ type: "text", text: "A".repeat(7000) }],
		isError: false,
		timestamp: 4,
	});

	const snapshot = snapshotMainContext({
		cwd: "/repo/app",
		model: makeModel({ contextWindow: 64_000 }),
		sessionManager: sm,
		getSystemPromptOptions: () => ({
			cwd: "/repo/app",
			contextFiles: [{ path: "/repo/app/AGENTS.md", content: "Use strict TypeScript." }],
		}),
	});

	assert.equal(snapshot.cwd, "/repo/app");
	assert.equal(snapshot.messageCount, 2);
	assert.doesNotMatch(snapshot.transcript, /INTERNAL MAIN TOOLS PROMPT/);
	assert.doesNotMatch(snapshot.transcript, /private chain of thought/);
	assert.match(snapshot.transcript, /\[User\]: Why are we using JWT\?/);
	assert.match(snapshot.transcript, /\[Assistant\]: Let me check auth\.ts\./);
	assert.match(snapshot.transcript, /\[Assistant tool calls\]: write\(path="auth\.ts"/);
	assert.match(snapshot.transcript, /more characters truncated/);
	assert.match(snapshot.projectContext, /Use strict TypeScript\./);

	// Appending more messages to main session later must not mutate the snapshot.
	sm.appendMessage({ role: "user", content: "Later main message", timestamp: 5 });
	assert.doesNotMatch(snapshot.transcript, /Later main message/);
});

test("snapshotMainContext trims oldest messages when exceeding context budget", () => {
	const sm = SessionManager.inMemory("/repo/app");
	for (let i = 1; i <= 20; i++) {
		sm.appendMessage({
			role: "user",
			content: `Message ${i}: ${"z".repeat(1500)}`,
			timestamp: i,
		});
	}

	const snapshot = snapshotMainContext({
		cwd: "/repo/app",
		model: makeModel({ contextWindow: 8_000 }), // clamps to MIN_TRANSCRIPT_CHARS = 16_000
		sessionManager: sm,
	});

	assert.equal(snapshot.truncated, true);
	assert.match(snapshot.transcript, /Earlier main-session messages omitted/);
	assert.match(snapshot.transcript, /Message 20:/);
	assert.doesNotMatch(snapshot.transcript, /Message 1:/);
});

test("buildSideRequestContext omits tools and skips failed/aborted prior turns", () => {
	const model = makeModel();
	const snapshot: MainContextSnapshot = {
		cwd: "/repo/app",
		transcript: "[User]: We picked PostgreSQL.",
		projectContext: "",
		messageCount: 1,
		truncated: false,
		capturedAt: 100,
	};

	const base = { question: "Q1", answer: "A1", id: 1, timestamp: 1, thinking: "" };
	const ctx = buildSideRequestContext({
		snapshot,
		priorTurns: [
			{ ...base, status: "complete", source: makeAssistantMessage({ text: "A1" }) },
			{ ...base, status: "error" },
			{ ...base, status: "aborted" },
		],
		question: "Q4 follow-up",
		model,
		timestamp: 10,
	});

	assert.equal(ctx.tools, undefined);
	assert.match(ctx.systemPrompt ?? "", /strictly read-only and have no tools/);
	assert.doesNotMatch(ctx.systemPrompt ?? "", /PostgreSQL/);
	assert.deepEqual(
		ctx.messages.map((m) => m.role),
		["user", "assistant", "user"],
	);
	assert.match(contentText(ctx.messages[0]!.content), /We picked PostgreSQL\.[\s\S]*Q1/);
	assert.equal(contentText(ctx.messages[1]!.content), "A1");
	assert.equal(contentText(ctx.messages[2]!.content), "Q4 follow-up");
});

// ============================================================================
// 3. SideConversation streaming, cancellation, errors, and disposal
// ============================================================================

test("SideConversation streams multi-turn replies with isolated sessionId and disableContinuation", async () => {
	const calls: Array<{ context: Context; options?: ModelsSimpleStreamOptions }> = [];
	const model = makeModel();

	const client: SideModelClient = {
		getModel: () => model,
		getThinkingLevel: () => "medium",
		streamSimple: (_m, context, options) => {
			calls.push({ context, options });
			const stream = createAssistantMessageEventStream();
			const replyText = calls.length === 1 ? "JWT is stateless." : "Refresh tokens rotate on use.";
			const partial = makeAssistantMessage({ text: "" });
			queueMicrotask(() => {
				stream.push({ type: "start", partial });
				stream.push({ type: "thinking_start", contentIndex: 0, partial });
				stream.push({ type: "thinking_delta", contentIndex: 0, delta: "checking", partial });
				stream.push({ type: "thinking_end", contentIndex: 0, content: "checking", partial });
				partial.content = [{ type: "text", text: "" }];
				stream.push({ type: "text_start", contentIndex: 0, partial });
				const half = Math.ceil(replyText.length / 2);
				partial.content = [{ type: "text", text: replyText.slice(0, half) }];
				stream.push({ type: "text_delta", contentIndex: 0, delta: replyText.slice(0, half), partial });
				partial.content = [{ type: "text", text: replyText }];
				stream.push({ type: "text_delta", contentIndex: 0, delta: replyText.slice(half), partial });
				stream.push({ type: "text_end", contentIndex: 0, content: replyText, partial });
				stream.push({ type: "done", reason: "stop", message: makeAssistantMessage({ text: replyText }) });
				stream.end();
			});
			return stream;
		},
	};

	const snapshot: MainContextSnapshot = {
		cwd: "/repo",
		transcript: "[User]: Auth uses JWT.",
		projectContext: "",
		messageCount: 1,
		truncated: false,
		capturedAt: Date.now(),
	};

	const conv = new SideConversation({ snapshot, client });
	const turn1 = await conv.submit("Why JWT?");
	assert.equal(turn1?.status, "complete");
	assert.equal(turn1?.answer, "JWT is stateless.");
	assert.equal(turn1?.thinking, "checking");
	assert.equal(conv.isStreaming, false);

	const turn2 = await conv.submit("What about refresh tokens?");
	assert.equal(turn2?.status, "complete");
	assert.equal(turn2?.answer, "Refresh tokens rotate on use.");

	assert.equal(calls.length, 2);
	assert.equal(calls[0]!.options?.disableContinuation, true);
	assert.equal(calls[0]!.options?.sessionId, conv.id);
	assert.equal(calls[0]!.options?.reasoning, "medium");
	assert.equal(calls[0]!.context.tools, undefined);
	assert.equal(calls[1]!.context.messages.length, 3);
});

test("SideConversation cancellation ignores late chunks and allows follow-ups", async () => {
	const model = makeModel();
	const firstStream = createAssistantMessageEventStream();
	let firstAborted = false;
	let callCount = 0;

	const client: SideModelClient = {
		getModel: () => model,
		getThinkingLevel: () => "off",
		streamSimple: (_m, _ctx, options) => {
			callCount++;
			if (callCount === 1) {
				options?.signal?.addEventListener("abort", () => {
					firstAborted = true;
				});
				const partial = makeAssistantMessage({ text: "Partial" });
				queueMicrotask(() => {
					firstStream.push({ type: "start", partial });
					firstStream.push({ type: "text_delta", contentIndex: 0, delta: "Partial", partial });
				});
				return firstStream;
			}
			const s = createAssistantMessageEventStream();
			const msg = makeAssistantMessage({ text: "Second answer" });
			queueMicrotask(() => {
				s.push({ type: "start", partial: msg });
				s.push({ type: "text_delta", contentIndex: 0, delta: "Second answer", partial: msg });
				s.push({ type: "done", reason: "stop", message: msg });
				s.end();
			});
			return s;
		},
	};

	const snapshot: MainContextSnapshot = {
		cwd: "/repo",
		transcript: "",
		projectContext: "",
		messageCount: 0,
		truncated: false,
		capturedAt: Date.now(),
	};

	const conv = new SideConversation({ snapshot, client });
	const firstPromise = conv.submit("First");
	await waitFor(() => conv.turns[0]?.answer === "Partial");

	assert.equal(conv.cancelActiveRequest(), true);
	assert.equal(firstAborted, true);
	assert.equal(conv.isStreaming, false);
	assert.equal(conv.turns[0]?.status, "aborted");
	assert.equal(conv.turns[0]?.answer, "Partial");

	// Late chunk from cancelled request must be ignored.
	firstStream.push({
		type: "text_delta",
		contentIndex: 0,
		delta: " STALE",
		partial: makeAssistantMessage({ text: "Partial STALE" }),
	});
	firstStream.end();
	await firstPromise;
	assert.equal(conv.turns[0]?.answer, "Partial");

	// Follow-up turn succeeds cleanly.
	const second = await conv.submit("Second");
	assert.equal(second?.status, "complete");
	assert.equal(second?.answer, "Second answer");
});

test("SideConversation handles stream errors and missing model gracefully", async () => {
	let currentModel: Model<Api> | undefined = makeModel();
	const client: SideModelClient = {
		getModel: () => currentModel,
		getThinkingLevel: () => "off",
		streamSimple: () => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				s.push({
					type: "error",
					reason: "error",
					error: makeAssistantMessage({ text: "", stopReason: "error", errorMessage: "Rate limited" }),
				});
				s.end();
			});
			return s;
		},
	};

	const snapshot: MainContextSnapshot = {
		cwd: "/repo",
		transcript: "",
		projectContext: "",
		messageCount: 0,
		truncated: false,
		capturedAt: Date.now(),
	};

	const conv = new SideConversation({ snapshot, client });
	const errTurn = await conv.submit("Trigger error");
	assert.equal(errTurn?.status, "error");
	assert.equal(errTurn?.errorMessage, "Rate limited");

	currentModel = undefined;
	const noModelTurn = await conv.submit("Without model");
	assert.equal(noModelTurn?.status, "error");
	assert.match(noModelTurn?.errorMessage ?? "", /No model selected/);
});

// ============================================================================
// 4. Overlay rendering, input, scrolling, focus, and draft preservation
// ============================================================================

test("BtwOverlay fits within width and height, handles multiline input, Esc, Ctrl+C, and scrolling", async () => {
	const model = makeModel();
	const longMarkdown = [
		"# Overview",
		"",
		...Array.from({ length: 40 }, (_, i) => `- Bullet point ${i + 1} with \`inlineCode()\``),
	].join("\n");

	const client: SideModelClient = {
		getModel: () => model,
		getThinkingLevel: () => "off",
		streamSimple: () => {
			const s = createAssistantMessageEventStream();
			const msg = makeAssistantMessage({ text: longMarkdown });
			queueMicrotask(() => {
				s.push({ type: "start", partial: msg });
				s.push({ type: "text_delta", contentIndex: 0, delta: longMarkdown, partial: msg });
				s.push({ type: "done", reason: "stop", message: msg });
				s.end();
			});
			return s;
		},
	};

	const snapshot: MainContextSnapshot = {
		cwd: "/repo",
		transcript: "[User]: Context",
		projectContext: "",
		messageCount: 1,
		truncated: false,
		capturedAt: Date.now(),
	};

	const conv = new SideConversation({ snapshot, client });
	const { tui } = createMockTui({ columns: 80, rows: 24 });
	let closedCount = 0;

	const overlay = new BtwOverlay({
		tui,
		theme: createMockTheme(),
		keybindings: createMockKeybindings(),
		conversation: conv,
		getModelLabel: () => model.id,
		done: () => {
			closedCount++;
		},
	});

	// Propagates Focusable to embedded Editor so IME CURSOR_MARKER appears.
	overlay.focused = true;
	assert.equal(overlay.focused, true);

	for (const width of [28, 60, 80]) {
		const lines = overlay.render(width);
		assert.ok(lines.length <= resolveMaxOverlayHeight(24), `height ${lines.length} exceeded max`);
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= width, `line width ${visibleWidth(line)} exceeded ${width}`);
		}
		assert.ok(
			lines.some((line) => line.includes(CURSOR_MARKER)),
			"expected CURSOR_MARKER when focused",
		);
	}

	// Multiline editing: Shift+Enter inserts newline, Enter submits.
	overlay.handleInput("H");
	overlay.handleInput("i");
	overlay.handleInput("\n"); // newline
	overlay.handleInput("2");
	assert.equal(conv.draft, "Hi\n2");

	overlay.handleInput("\r"); // submit
	await waitFor(() => conv.turns[0]?.status === "complete");
	assert.equal(conv.turns[0]?.question, "Hi\n2");
	assert.equal(conv.draft, "");

	// Rendered output stays within bounds and shows the end of the long Markdown reply.
	const atBottom = overlay.render(76);
	assert.ok(atBottom.length <= resolveMaxOverlayHeight(24));
	const bottomPlain = atBottom.map(stripTerminalSequences).join("\n");
	assert.match(bottomPlain, /Bullet point 40/);
	assert.match(bottomPlain, /↑ \d+/);

	// Scroll up with PageUp and verify top heading becomes visible.
	for (let i = 0; i < 6; i++) {
		overlay.handleInput("\x1b[5~"); // PageUp
	}
	const atTop = overlay.render(76).map(stripTerminalSequences).join("\n");
	assert.match(atTop, /Overview/);
	assert.match(atTop, /↓ \d+/);

	// Mouse wheel scrolls down cleanly.
	const wheelRes = overlay.handleMouse({
		type: "wheel",
		button: "none",
		x: 10,
		y: 5,
		screenX: 10,
		screenY: 5,
		width: 76,
		height: 19,
		shift: false,
		alt: false,
		ctrl: false,
		wheelDelta: 3,
	});
	assert.equal(wheelRes?.handled, true);

	// Draft survives Esc dismiss and restores on resume.
	overlay.handleInput("u");
	overlay.handleInput("n");
	overlay.handleInput("\x1b"); // Esc
	assert.equal(closedCount, 1);
	assert.equal(conv.draft, "un");
	overlay.dispose();

	const resumed = new BtwOverlay({
		tui,
		theme: createMockTheme(),
		keybindings: createMockKeybindings(),
		conversation: conv,
		getModelLabel: () => model.id,
		done: () => {
			closedCount++;
		},
	});
	const resumedText = resumed.render(76).map(stripTerminalSequences).join("\n");
	assert.match(resumedText, /un/);
	resumed.dispose();
});

test("BtwOverlay handles Ctrl+C states, scroll lock during streaming, and tiny terminals", async () => {
	const model = makeModel();
	const stream = createAssistantMessageEventStream();
	const client: SideModelClient = {
		getModel: () => model,
		getThinkingLevel: () => "off",
		streamSimple: () => stream,
	};
	const snapshot: MainContextSnapshot = {
		cwd: "/repo",
		transcript: "",
		projectContext: "",
		messageCount: 0,
		truncated: false,
		capturedAt: Date.now(),
	};
	const conv = new SideConversation({ snapshot, client });
	const { tui } = createMockTui({ columns: 60, rows: 20 });
	let closed = 0;

	const overlay = new BtwOverlay({
		tui,
		theme: createMockTheme(),
		keybindings: createMockKeybindings(),
		conversation: conv,
		getModelLabel: () => model.id,
		done: () => {
			closed++;
		},
	});

	// Start a long streaming answer.
	const submitPromise = conv.submit("Long answer");
	const lines1 = Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`).join("\n");
	const partial1 = makeAssistantMessage({ text: lines1 });
	stream.push({ type: "start", partial: partial1 });
	stream.push({ type: "text_delta", contentIndex: 0, delta: lines1, partial: partial1 });
	await waitFor(() => conv.turns[0]?.answer === lines1);

	overlay.render(56);
	// Scroll up to top while streaming.
	for (let i = 0; i < 6; i++) {
		overlay.handleInput("\x1b[5~"); // PageUp
	}
	const scrolledBefore = overlay.render(56).map(stripTerminalSequences).join("\n");
	assert.match(scrolledBefore, /Line 1\b/);

	// Append more streaming content; viewport stays pinned where user scrolled.
	const lines2 = `${lines1}\nLine 21\nLine 22`;
	const partial2 = makeAssistantMessage({ text: lines2 });
	stream.push({ type: "text_delta", contentIndex: 0, delta: "\nLine 21\nLine 22", partial: partial2 });
	await waitFor(() => conv.turns[0]?.answer === lines2);
	const scrolledAfter = overlay.render(56).map(stripTerminalSequences).join("\n");
	assert.match(scrolledAfter, /Line 1\b/);
	assert.doesNotMatch(scrolledAfter, /Line 22\b/);

	// Ctrl+C while streaming cancels the stream without closing the overlay.
	overlay.handleInput("\x03");
	assert.equal(closed, 0);
	assert.equal(conv.isStreaming, false);
	assert.equal(conv.turns[0]?.status, "aborted");
	stream.end();
	await submitPromise;

	// Ctrl+C while idle with draft text clears the draft without closing.
	overlay.handleInput("d");
	overlay.handleInput("r");
	assert.equal(conv.draft, "dr");
	overlay.handleInput("\x03");
	assert.equal(closed, 0);
	assert.equal(conv.draft, "");

	// Ctrl+C while idle and empty closes the overlay.
	overlay.handleInput("\x03");
	assert.equal(closed, 1);
	overlay.dispose();

	// Tiny terminal dimensions still fit within maxHeight and width.
	const tinyTui = createMockTui({ columns: 20, rows: 8 }).tui;
	const tinyOverlay = new BtwOverlay({
		tui: tinyTui,
		theme: createMockTheme(),
		keybindings: createMockKeybindings(),
		conversation: conv,
		getModelLabel: () => "very-long-model-identifier-name",
		done: () => {},
	});
	const tinyLines = tinyOverlay.render(20);
	assert.ok(tinyLines.length <= resolveMaxOverlayHeight(8), `tiny height ${tinyLines.length} exceeded max`);
	for (const line of tinyLines) {
		assert.ok(visibleWidth(line) <= 20, `tiny line width ${visibleWidth(line)} exceeded 20`);
	}
	tinyOverlay.dispose();
});

// ============================================================================
// 5. End-to-end Pi AgentSession integration (isolation, lifecycle, concurrency)
// ============================================================================

interface RecordedProviderCall {
	model: Model<Api>;
	systemPrompt: string;
	effectiveLimit: number;
	toolsCount: number;
	userTexts: string[];
	reference: string;
	options: StreamOptions | undefined;
}

async function startPiSession({
	t,
	providerHandler,
	mode = "tui",
	credential = () => "mock-key",
}: {
	t: TestContext;
	providerHandler: (call: RecordedProviderCall) => ReturnType<typeof createAssistantMessageEventStream>;
	mode?: "tui" | "rpc";
	credential?: () => string;
}) {
	const sessionDir = mkdtempSync(join(tempDir, "session-"));
	t.after(() => rmSync(sessionDir, { recursive: true, force: true }));

	const calls: RecordedProviderCall[] = [];
	const testModel = makeModel({ id: "btw-mock", provider: "mock-btw" });

	const recordCall: Provider["stream"] = (model, context, options) => {
		const record: RecordedProviderCall = {
			model,
			systemPrompt: getCurrentSystemPrompt(context.messages) ?? "",
			effectiveLimit: clampMaxTokensToContext(model, context, options?.maxTokens ?? model.maxTokens),
			toolsCount: getCurrentTools(context.messages).length,
			userTexts: context.messages
				.filter((m) => m.role === "user")
				.map((m) => (typeof m.content === "string" ? m.content : contentText(m.content.slice(-1)))),
			reference: context.messages
				.filter((m) => m.role === "user")
				.map((m) => (typeof m.content === "string" ? "" : contentText(m.content.slice(0, -1))))
				.join(""),
			options,
		};
		calls.push(record);
		return providerHandler(record);
	};

	const mockProvider: Provider = {
		id: "mock-btw",
		name: "Mock BTW Provider",
		auth: {
			apiKey: {
				name: "mock",
				async resolve() {
					return { auth: { apiKey: credential() }, source: "mock" };
				},
			},
		},
		getModels: () => [
			testModel,
			{ ...testModel, id: "other" },
			{ ...testModel, id: "small", contextWindow: 8192 },
			{ ...testModel, id: "third" },
		],
		stream: recordCall,
		streamSimple: recordCall,
	};

	const resourceLoader = new DefaultResourceLoader({
		cwd: sessionDir,
		agentDir: join(sessionDir, "agent"),
		noExtensions: true,
		additionalExtensionPaths: [resolve("index.ts")],
		noSkills: true,
		noThemes: true,
		noPromptTemplates: true,
	});
	await resourceLoader.reload();

	const { session } = await createAgentSession({
		cwd: sessionDir,
		agentDir: join(sessionDir, "agent"),
		resourceLoader,
		sessionManager: SessionManager.inMemory(sessionDir),
	});

	t.after(async () => {
		await session.abort();
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	});

	session.modelRuntime.registerNativeProvider(mockProvider);
	await session.modelRuntime.refresh({ allowNetwork: false, providers: ["mock-btw"] });
	const resolvedModel = session.modelRuntime.getModel("mock-btw", "btw-mock");
	assert.ok(resolvedModel, "Mock provider model should be registered");
	await session.setModel(resolvedModel);

	const notifications: Array<{ message: string; type?: string }> = [];
	const mainEditorInputs: string[] = [];
	const mainEditor: Component & { focused: boolean } = {
		focused: true,
		render: () => [],
		invalidate: () => {},
		handleInput: (data: string) => {
			mainEditorInputs.push(data);
		},
	};
	let focusedComp: Component | null = mainEditor;
	const setFocusedComponent = (next: Component | null) => {
		if (focusedComp && "focused" in focusedComp) {
			(focusedComp as Component & { focused: boolean }).focused = false;
		}
		focusedComp = next;
		if (next && "focused" in next) {
			(next as Component & { focused: boolean }).focused = true;
		}
	};

	const { tui } = createMockTui({ columns: 80, rows: 26 });
	(tui as TUI & { getFocusedComponent(): Component | null }).getFocusedComponent = () => focusedComp;

	const terminalInputListeners = new Set<TerminalInputHandler>();
	const sendTerminalInput = (data: string): { consumed: boolean } => {
		let current = data;
		for (const listener of [...terminalInputListeners]) {
			const res = listener(current);
			if (res?.consume) return { consumed: true };
			if (res?.data !== undefined) current = res.data;
		}
		if (current.length > 0) {
			focusedComp?.handleInput?.(current);
		}
		return { consumed: false };
	};

	let activeOverlay:
		| {
				component: Component & { dispose?(): void };
				close: () => void;
				handle: OverlayHandle;
				options?: {
					overlay?: boolean;
					overlayOptions?: OverlayOptions | (() => OverlayOptions);
					onHandle?: (handle: OverlayHandle) => void;
				};
		  }
		| undefined;

	const uiContext: Partial<ExtensionUIContext> = {
		notify: (message, type) => {
			notifications.push({ message, type });
		},
		onTerminalInput: (handler) => {
			terminalInputListeners.add(handler);
			return () => {
				terminalInputListeners.delete(handler);
			};
		},
		custom: async (factory, options) => {
			return await new Promise((resolveDone) => {
				let closed = false;
				let component: (Component & { dispose?(): void }) | undefined;
				let handle: OverlayHandle | undefined;
				const close = (value?: unknown) => {
					if (closed) return;
					closed = true;
					handle?.hide();
					component?.dispose?.();
					if (activeOverlay?.close === close) {
						activeOverlay = undefined;
					}
					resolveDone(value as never);
				};
				Promise.resolve(factory(tui, createMockTheme(), createMockKeybindings(), close)).then((comp) => {
					if (closed) {
						comp.dispose?.();
						return;
					}
					component = comp;
					const preFocus = focusedComp;
					let hidden = false;
					const overlayHandle: OverlayHandle = {
						hide: () => {
							if (focusedComp === comp) setFocusedComponent(preFocus);
						},
						setHidden: (nextHidden) => {
							if (hidden === nextHidden) return;
							hidden = nextHidden;
							if (hidden) {
								if (focusedComp === comp) setFocusedComponent(preFocus);
							} else {
								setFocusedComponent(comp);
							}
						},
						isHidden: () => hidden,
						focus: () => {
							if (!hidden) setFocusedComponent(comp);
						},
						unfocus: (unfocusOptions) => {
							if (focusedComp === comp) {
								setFocusedComponent(unfocusOptions ? unfocusOptions.target : preFocus);
							}
						},
						isFocused: () => focusedComp === comp,
						getBounds: () => undefined,
					};
					handle = overlayHandle;
					activeOverlay = { component: comp, close, handle: overlayHandle, options };
					setFocusedComponent(comp);
					options?.onHandle?.(overlayHandle);
				});
			});
		},
	};

	await session.bindExtensions({
		mode,
		uiContext: uiContext as ExtensionUIContext,
	});

	return {
		session,
		calls,
		notifications,
		mainEditor,
		mainEditorInputs,
		sendTerminalInput,
		getFocusedComponent: () => focusedComp,
		setFocusedComponent,
		getTerminalInputListenerCount: () => terminalInputListeners.size,
		getActiveOverlay: () => activeOverlay,
	};
}

test("position completions cover every quarter step plus reset", () => {
	const names = getBtwCompletions({ argumentPrefix: "position ", hasPrevious: false })!.map((item) => item.value);
	assert.equal(names.length, 26);
	assert.ok(names.includes("position upper-left"));
	assert.ok(names.includes("position lower-center"));
	assert.ok(names.includes("position reset"));
	assert.equal(new Set(positions.map((p) => p.point.join(","))).size, 25);
	for (const { name, short, point } of positions) {
		assert.deepEqual(parsePosition(name), point);
		assert.deepEqual(parsePosition(short), point);
	}
	assert.deepEqual(parsePosition("cr"), [75, 50]);
	assert.equal(getBtwCompletions({ argumentPrefix: "pos cr", hasPrevious: false })?.[0]?.value, "pos cr");
	for (const size of ["small", "medium", "large"]) assert.deepEqual(parseSize(size[0]!), parseSize(size));
});

test("size and position persist independently without changing the side draft", async (t) => {
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tempDir, "profile-"));
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	});
	const options = { t, providerHandler: () => assert.fail("size must not submit a question") };
	const { session, notifications, getActiveOverlay } = await startPiSession(options);
	await session.prompt("/btw size");
	assert.match(notifications.at(-1)!.message, /medium · 70 columns × 60%/);
	const first = session.prompt("/btw");
	await waitFor(() => !!getActiveOverlay());
	const editor = getActiveOverlay()!.component;
	for (const key of "draft\x1b") editor.handleInput?.(key);
	await first;
	await session.prompt("/btw pos tr");
	await session.prompt("/btw position 105 5");
	assert.equal(notifications.at(-1)?.type, "error");
	await session.prompt("/btw size small");
	await session.prompt("/btw size 2 101");
	assert.equal(notifications.at(-1)?.type, "error");
	const resumed = session.prompt("/btw resume");
	await waitFor(() => !!getActiveOverlay());
	const overlay = getActiveOverlay()!;
	const layout = overlay.options?.overlayOptions as OverlayOptions;
	assert.equal(layout.width, 60);
	assert.equal(layout.col, "100%");
	assert.equal(layout.row, "0%");
	const lines = overlay.component.render(60);
	assert.equal(lines.length, 13);
	assert.match(lines.join("\n"), /draft/);
	overlay.component.handleInput?.("\x1b");
	await resumed;
	await session.prompt("/btw size 90 75");
	await session.prompt("/btw position 40 25");
	const other = await startPiSession(options);
	await other.session.prompt("/btw size");
	assert.match(other.notifications.at(-1)!.message, /90 columns × 75%/);
	await other.session.prompt("/btw size reset");
	await session.prompt("/btw size");
	assert.match(notifications.at(-1)!.message, /medium/);
	await other.session.prompt("/btw position");
	assert.match(other.notifications.at(-1)!.message, /horizontal 40% · vertical 25%/);
	await other.session.prompt("/btw position reset");
	assert.match(other.notifications.at(-1)!.message, /horizontal 50% · vertical 35%/);
});

test("unscoped cycling while streaming only changes the next side request", async () => {
	const main = makeModel();
	const second = makeModel({ id: "second" });
	const active = createAssistantMessageEventStream();
	const requested: string[] = [];
	const conv = new SideConversation({
		snapshot: blankSnapshot,
		client: {
			getModel: () => main,
			getAvailable: () => [main, second],
			getScopedModels: () => [],
			getThinkingLevel: () => undefined,
			streamSimple: (model) => {
				requested.push(model.id);
				if (requested.length === 1) return active;
				const next = createAssistantMessageEventStream();
				next.push({
					type: "done",
					reason: "stop",
					message: makeAssistantMessage({ text: "second answer", model: model.id }),
				});
				return next;
			},
		},
	});
	const initial = conv.submit("first");
	conv.cycleModel(1);
	assert.equal(conv.isStreaming, true);
	active.push({ type: "done", reason: "stop", message: makeAssistantMessage({ text: "first answer" }) });
	assert.equal((await initial)?.status, "complete");
	await conv.submit("second");
	assert.deepEqual(requested, [main.id, second.id]);
	conv.dispose();
});

test("Ctrl+P cycles scoped models and Shift+Tab changes only side reasoning", async (t) => {
	const { session, calls, getActiveOverlay } = await startPiSession({
		t,
		providerHandler: ({ model }) => {
			const stream = createAssistantMessageEventStream();
			stream.push({
				type: "done",
				reason: "stop",
				message: makeAssistantMessage({ text: "answered", model: model.id, provider: model.provider }),
			});
			return stream;
		},
	});
	const main = session.model!;
	const small = session.modelRuntime.getModel("mock-btw", "small")!;
	const third = session.modelRuntime.getModel("mock-btw", "third")!;
	const missing = { ...main, id: "unavailable" };
	session.setScopedModels([main, missing, third, small].map((model) => ({ model })));
	const run = session.prompt("/btw");
	await waitFor(() => !!getActiveOverlay());
	const editor = getActiveOverlay()!.component;
	const key = (input: string) => editor.handleInput?.(input);
	const view = () => editor.render(80).join("\n");
	for (const ch of "draft") key(ch);
	key("\x10");
	assert.match(view(), /mock-btw\/third/);
	key("\x10");
	assert.match(view(), /mock-btw\/small/);
	key("\x10");
	assert.match(view(), /mock-btw\/btw-mock/);
	session.setScopedModels([{ model: missing }]);
	key("\x10");
	assert.match(view(), /No available models/);
	const originalThinking = session.thinkingLevel;
	session.setScopedModels([{ model: small, thinkingLevel: "low" }, { model: third }]);
	key("\x10");
	assert.match(view(), /mock-btw\/small · low/);
	key("\x1b[Z");
	assert.match(view(), /mock-btw\/small · medium/);
	assert.equal(session.thinkingLevel, originalThinking);
	assert.equal(calls.length, 0);
	key("\r");
	await waitFor(() => view().includes("answered"));
	assert.equal(calls[0]?.model.id, "small");
	assert.deepEqual(calls[0]?.userTexts, ["draft"]);
	assert.equal((calls[0]?.options as ModelsSimpleStreamOptions)?.reasoning, "medium");
	assert.equal(session.model?.id, main.id);
	key("\x1b");
	await run;
});

test("side picker searches, cancels, resumes and resets without changing Pi's model", async (t) => {
	const { session, calls, getActiveOverlay } = await startPiSession({
		t,
		providerHandler: ({ model }) => {
			const stream = createAssistantMessageEventStream();
			stream.push({
				type: "done",
				reason: "stop",
				message: makeAssistantMessage({ text: "answered", model: model.id, provider: model.provider }),
			});
			return stream;
		},
	});
	const send = (text: string) => {
		for (const ch of text) getActiveOverlay()!.component.handleInput?.(ch);
	};
	const view = () => getActiveOverlay()!.component.render(80).join("\n");
	const first = session.prompt("/btw");
	await waitFor(() => !!getActiveOverlay());
	send("/model\rsmall\r");
	assert.match(view(), /mock-btw\/small/);
	send("/model\rzzz\r");
	assert.match(view(), /No matching models/);
	send("\x1b");
	assert.match(view(), /mock-btw\/small/);
	assert.equal(calls.length, 0);
	send("\x1b");
	await first;
	const resumed = session.prompt("/btw resume");
	await waitFor(() => !!getActiveOverlay());
	send("pinned\r");
	await waitFor(() => view().includes("answered"));
	assert.equal(session.model?.id, "btw-mock");
	assert.equal(calls[0]?.model.id, "small");
	send("/model\rmain\rdefault\r");
	await waitFor(() => view().split("answered").length === 3);
	assert.equal(calls[1]?.model.id, "btw-mock");
	send("/model\rsmall\r\x1b");
	await resumed;
	const fresh = session.prompt("/btw fresh Check default model");
	await waitFor(() => calls.length === 3 && !!getActiveOverlay());
	assert.equal(calls[2]?.model.id, "btw-mock");
	assert.deepEqual(calls[2]?.userTexts, ["Check default model"]);
	send("\x1b");
	await fresh;
});

test("resume after model and auth switch recalculates Pi output allowance with real provider context", async (t) => {
	let key = "first-key";
	const { session, calls, getActiveOverlay } = await startPiSession({
		t,
		credential: () => key,
		providerHandler: ({ model }) => {
			const stream = createAssistantMessageEventStream();
			const message = makeAssistantMessage({
				text: "answer",
				model: model.id,
				provider: model.provider,
				usage: { ...ZERO_USAGE, input: 12000, totalTokens: 12000 },
			});
			stream.push({ type: "done", reason: "stop", message });
			return stream;
		},
	});
	const first = session.prompt("/btw initial");
	await waitFor(() => !!getActiveOverlay()?.component.render(76).join("").includes("answer"));
	getActiveOverlay()!.component.handleInput?.("\x1b");
	await first;
	const small = session.modelRuntime.getModel("mock-btw", "small");
	assert.ok(small);
	key = "second-key";
	await session.setModel(small);
	const resumed = session.prompt("/btw resume");
	await waitFor(() => !!getActiveOverlay());
	for (const ch of "more\r") getActiveOverlay()!.component.handleInput?.(ch);
	await waitFor(() => calls.length === 2);
	getActiveOverlay()!.component.handleInput?.("\x1b");
	await resumed;
	assert.deepEqual(
		calls.map((call) => call.model.id),
		["btw-mock", "small"],
	);
	assert.deepEqual(
		calls.map((call) => call.options?.apiKey),
		["first-key", "second-key"],
	);
	assert.deepEqual(calls[1]!.userTexts, ["initial", "more"]);
	assert.equal(calls[1]!.effectiveLimit, 1024);
});

test("shutdown aborts a live side stream and dismisses its overlay", async (t) => {
	const stream = createAssistantMessageEventStream();
	const { session, calls, getActiveOverlay } = await startPiSession({ t, providerHandler: () => stream });
	const run = session.prompt("/btw wait");
	await waitFor(() => !!calls[0]?.options?.signal && !!getActiveOverlay());
	await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	assert.equal(calls[0]?.options?.signal?.aborted, true);
	assert.equal(getActiveOverlay(), undefined);
	stream.end();
	await run;
});

test("/btw fresh skips inherited context even on resume, while regular /btw restores it", async (t) => {
	const { session, calls, getActiveOverlay } = await startPiSession({
		t,
		providerHandler: () => {
			const stream = createAssistantMessageEventStream();
			const message = makeAssistantMessage({ text: "Test reply", provider: "mock-btw", model: "btw-mock" });
			queueMicrotask(() => {
				stream.push({ type: "done", reason: "stop", message });
				stream.end();
			});
			return stream;
		},
	});
	await session.prompt("MAIN_ONLY");
	const screen = () => getActiveOverlay()?.component.render(76).map(stripTerminalSequences).join("\n") ?? "";
	async function open(command: string) {
		const run = session.prompt(command);
		await waitFor(() => !!getActiveOverlay());
		return async () => {
			getActiveOverlay()!.component.handleInput?.("\x1b");
			await run;
		};
	}
	let close = await open("/btw fresh");
	assert.match(screen(), /No main conversation or project context/);
	assert.equal(calls.length, 1);
	await close();
	close = await open("/btw fresh First question");
	await waitFor(() => screen().includes("Test reply"));
	assert.match(screen(), /fresh/);
	assert.equal(calls[1]!.reference, "");
	assert.deepEqual(calls[1]!.userTexts, ["First question"]);
	await close();
	close = await open("/btw resume");
	assert.match(screen(), /fresh/);
	for (const key of "Next question\r") getActiveOverlay()!.component.handleInput?.(key);
	await waitFor(() => calls.length === 3);
	assert.equal(calls[2]!.reference, "");
	assert.deepEqual(calls[2]!.userTexts, ["First question", "Next question"]);
	await close();
	close = await open("/btw freshwater");
	await waitFor(() => calls.length === 4);
	assert.match(calls[3]!.reference, /MAIN_ONLY/);
	assert.deepEqual(calls[3]!.userTexts, ["freshwater"]);
	await close();
});

test("end-to-end: /btw, /btw <question>, /btw resume, reset, isolation, and session_shutdown", async (t) => {
	let sideReplyCounter = 0;
	const { session, calls, getActiveOverlay } = await startPiSession({
		t,
		providerHandler: (call) => {
			const stream = createAssistantMessageEventStream();
			const isSide = call.options?.disableContinuation === true;
			const text = isSide ? `Side reply #${++sideReplyCounter}` : "Main agent reply about PostgreSQL";
			const msg = makeAssistantMessage({ text: text, provider: "mock-btw", model: "btw-mock" });
			queueMicrotask(() => {
				stream.push({ type: "start", partial: msg });
				stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: msg });
				stream.push({ type: "done", reason: "stop", message: msg });
				stream.end();
			});
			return stream;
		},
	});

	// Run one real main-session turn first.
	await session.prompt("We decided to use PostgreSQL.");
	const mainEntriesBefore = session.sessionManager.getEntries().length;
	const mainMessagesBefore = session.messages.length;

	// 1. /btw resume with no prior chat starts a fresh empty overlay.
	const resumeEmptyRun = session.prompt("/btw resume");
	await waitFor(() => getActiveOverlay() !== undefined);
	assert.equal(getActiveOverlay()?.options?.overlay, true);
	const emptyScreen = getActiveOverlay()!.component.render(76).map(stripTerminalSequences).join("\n");
	assert.match(emptyScreen, /Ask a quick side question/);
	getActiveOverlay()!.component.handleInput?.("\x1b"); // Esc closes
	await resumeEmptyRun;
	assert.equal(calls.length, 1); // No extra model call was sent yet

	// 2. /btw <question> starts fresh, snapshots main context, and immediately submits.
	const qRun = session.prompt("/btw Why did we choose PostgreSQL?");
	await waitFor(() => {
		const ov = getActiveOverlay();
		if (!ov) return false;
		return ov.component.render(76).map(stripTerminalSequences).join("\n").includes("Side reply #1");
	});

	const sideCall1 = calls[1]!;
	assert.equal(sideCall1.toolsCount, 0, "side chat must not declare tools");
	assert.equal(sideCall1.options?.disableContinuation, true);
	assert.notEqual(sideCall1.options?.sessionId, session.sessionManager.getSessionId());
	assert.doesNotMatch(sideCall1.systemPrompt, /PostgreSQL/);
	assert.match(sideCall1.reference, /We decided to use PostgreSQL\./);
	assert.match(sideCall1.reference, /Main agent reply about PostgreSQL/);
	assert.deepEqual(sideCall1.userTexts, ["Why did we choose PostgreSQL?"]);

	// Dismiss with Esc (preserving conversation).
	getActiveOverlay()!.component.handleInput?.("\x1b");
	await qRun;

	// 3. /btw resume restores the previous side conversation and supports multi-turn follow-up.
	const resumeRun = session.prompt("/btw resume");
	await waitFor(() => getActiveOverlay() !== undefined);
	const resumedScreen = getActiveOverlay()!.component.render(76).map(stripTerminalSequences).join("\n");
	assert.match(resumedScreen, /Why did we choose PostgreSQL\?/);
	assert.match(resumedScreen, /Side reply #1/);

	for (const ch of "And indexes?") {
		getActiveOverlay()!.component.handleInput?.(ch);
	}
	getActiveOverlay()!.component.handleInput?.("\r");
	await waitFor(() => {
		const ov = getActiveOverlay();
		if (!ov) return false;
		return ov.component.render(76).map(stripTerminalSequences).join("\n").includes("Side reply #2");
	});
	const sideCall2 = calls[2]!;
	assert.deepEqual(sideCall2.userTexts, ["Why did we choose PostgreSQL?", "And indexes?"]);
	assert.equal(sideCall2.options?.sessionId, sideCall1.options?.sessionId);
	getActiveOverlay()!.component.handleInput?.("\x1b");
	await resumeRun;

	// 4. /btw (no args) clears previous side chat and opens an empty overlay.
	const freshRun = session.prompt("/btw");
	await waitFor(() => getActiveOverlay() !== undefined);
	const freshScreen = getActiveOverlay()!.component.render(76).map(stripTerminalSequences).join("\n");
	assert.doesNotMatch(freshScreen, /Side reply #1/);
	assert.match(freshScreen, /Ask a quick side question/);
	getActiveOverlay()!.component.handleInput?.("\x1b");
	await freshRun;

	// 5. Verify complete isolation from main conversation history.
	assert.equal(session.sessionManager.getEntries().length, mainEntriesBefore);
	assert.equal(session.messages.length, mainMessagesBefore);
	const serializedMain = JSON.stringify(session.messages);
	assert.doesNotMatch(serializedMain, /Side reply/);
	assert.doesNotMatch(serializedMain, /And indexes/);
});

test("end-to-end: /btw runs concurrently while main agent is streaming without interrupting it", async (t) => {
	const mainGate = deferred<void>();
	const mainStarted = deferred<void>();
	let mainAborted = false;

	const { session, calls, getActiveOverlay } = await startPiSession({
		t,
		providerHandler: (call) => {
			const { options } = call;
			const stream = createAssistantMessageEventStream();
			const isSide = call.options?.disableContinuation === true;

			if (!isSide) {
				options?.signal?.addEventListener("abort", () => {
					mainAborted = true;
				});
				const partial = makeAssistantMessage({ text: "Working on main task..." });
				queueMicrotask(async () => {
					stream.push({ type: "start", partial });
					stream.push({ type: "text_delta", contentIndex: 0, delta: "Working on main task...", partial });
					mainStarted.resolve();
					await mainGate.promise;
					const finalMsg = makeAssistantMessage({
						text: "Working on main task... done!",
						provider: "mock-btw",
						model: "btw-mock",
					});
					stream.push({ type: "text_delta", contentIndex: 0, delta: " done!", partial: finalMsg });
					stream.push({ type: "done", reason: "stop", message: finalMsg });
					stream.end();
				});
				return stream;
			}

			const sideMsg = makeAssistantMessage({
				text: "Concurrent side answer",
				provider: "mock-btw",
				model: "btw-mock",
			});
			queueMicrotask(() => {
				stream.push({ type: "start", partial: sideMsg });
				stream.push({ type: "text_delta", contentIndex: 0, delta: "Concurrent side answer", partial: sideMsg });
				stream.push({ type: "done", reason: "stop", message: sideMsg });
				stream.end();
			});
			return stream;
		},
	});

	// Start main agent turn and wait until it is actively streaming.
	const mainTurnPromise = session.prompt("Implement auth middleware");
	await mainStarted.promise;
	assert.equal(session.isStreaming, true, "main agent must be streaming");

	// Invoke /btw while main agent is busy (exact same path InteractiveMode uses).
	const btwPromise = session.prompt("/btw Quick side question", { streamingBehavior: "steer" });
	await waitFor(() => {
		const ov = getActiveOverlay();
		if (!ov) return false;
		return ov.component.render(76).map(stripTerminalSequences).join("\n").includes("Concurrent side answer");
	});

	// Main agent is STILL streaming and was NOT aborted or interrupted.
	assert.equal(session.isStreaming, true);
	assert.equal(mainAborted, false);

	// Dismiss overlay and allow main agent to finish.
	getActiveOverlay()!.component.handleInput?.("\x1b");
	await btwPromise;

	mainGate.resolve();
	await mainTurnPromise;

	assert.equal(mainAborted, false);
	assert.equal(calls.length, 2);
	const mainText = JSON.stringify(session.messages);
	assert.match(mainText, /Working on main task\.\.\. done!/);
	assert.doesNotMatch(mainText, /Quick side question/);
	assert.doesNotMatch(mainText, /Concurrent side answer/);
});

test("end-to-end: starting a new /btw cancels stale in-flight request from previous side chat", async (t) => {
	let firstSideAborted = false;
	const firstSideStarted = deferred<void>();
	let sideCount = 0;

	const { session, getActiveOverlay } = await startPiSession({
		t,
		providerHandler: (call) => {
			const { options } = call;
			const stream = createAssistantMessageEventStream();
			sideCount++;
			if (sideCount === 1) {
				options?.signal?.addEventListener("abort", () => {
					firstSideAborted = true;
					stream.push({
						type: "error",
						reason: "aborted",
						error: makeAssistantMessage({ text: "", stopReason: "aborted" }),
					});
					stream.end();
				});
				queueMicrotask(() => {
					const partial = makeAssistantMessage({ text: "Slow start..." });
					stream.push({ type: "start", partial });
					stream.push({ type: "text_delta", contentIndex: 0, delta: "Slow start...", partial });
					firstSideStarted.resolve();
				});
				return stream;
			}
			const msg = makeAssistantMessage({ text: "Fresh answer", provider: "mock-btw", model: "btw-mock" });
			queueMicrotask(() => {
				stream.push({ type: "start", partial: msg });
				stream.push({ type: "text_delta", contentIndex: 0, delta: "Fresh answer", partial: msg });
				stream.push({ type: "done", reason: "stop", message: msg });
				stream.end();
			});
			return stream;
		},
	});

	// Start first side chat, wait for stream to begin, then dismiss with Esc while still streaming.
	const run1 = session.prompt("/btw Slow question");
	await firstSideStarted.promise;
	await waitFor(() => getActiveOverlay() !== undefined);
	getActiveOverlay()!.component.handleInput?.("\x1b");
	await run1;
	assert.equal(firstSideAborted, false, "Esc should preserve conversation without aborting");

	// Starting a fresh /btw <question> must abort the stale in-flight stream.
	const run2 = session.prompt("/btw Fresh question");
	await waitFor(() => firstSideAborted);
	await waitFor(() => {
		const ov = getActiveOverlay();
		if (!ov) return false;
		return ov.component.render(76).map(stripTerminalSequences).join("\n").includes("Fresh answer");
	});
	const screen = getActiveOverlay()!.component.render(76).map(stripTerminalSequences).join("\n");
	assert.doesNotMatch(screen, /Slow question/);
	assert.match(screen, /Fresh answer/);
	getActiveOverlay()!.component.handleInput?.("\x1b");
	await run2;
});

test("end-to-end: session_start with new session resets preserved side chat and non-TUI mode warns", async (t) => {
	const { session, getActiveOverlay } = await startPiSession({
		t,
		providerHandler: () => {
			const stream = createAssistantMessageEventStream();
			const msg = makeAssistantMessage({ text: "Session 1 side reply", provider: "mock-btw", model: "btw-mock" });
			queueMicrotask(() => {
				stream.push({ type: "start", partial: msg });
				stream.push({ type: "text_delta", contentIndex: 0, delta: "Session 1 side reply", partial: msg });
				stream.push({ type: "done", reason: "stop", message: msg });
				stream.end();
			});
			return stream;
		},
	});

	const run1 = session.prompt("/btw Remember this");
	await waitFor(() => {
		const ov = getActiveOverlay();
		if (!ov) return false;
		return ov.component.render(76).map(stripTerminalSequences).join("\n").includes("Session 1 side reply");
	});
	getActiveOverlay()!.component.handleInput?.("\x1b");
	await run1;

	// Simulate switching to a new session.
	await session.extensionRunner.emit({ type: "session_start", reason: "new" });

	const run2 = session.prompt("/btw resume");
	await waitFor(() => getActiveOverlay() !== undefined);
	const screen = getActiveOverlay()!.component.render(76).map(stripTerminalSequences).join("\n");
	assert.doesNotMatch(screen, /Session 1 side reply/);
	assert.match(screen, /Ask a quick side question/);
	getActiveOverlay()!.component.handleInput?.("\x1b");
	await run2;

	// Non-TUI mode warns cleanly.
	const rpcSession = await startPiSession({
		t,
		providerHandler: () => createAssistantMessageEventStream(),
		mode: "rpc",
	});
	await rpcSession.session.prompt("/btw hello");
	assert.equal(rpcSession.notifications.length, 1);
	assert.equal(rpcSession.notifications[0]?.type, "warning");
	assert.match(rpcSession.notifications[0]?.message ?? "", /interactive TUI mode/);
});

test("end-to-end: Esc while streaming preserves stream in background and /btw resume shows result", async (t) => {
	const sideGate = deferred<void>();
	const sideStarted = deferred<void>();

	const { session, getActiveOverlay } = await startPiSession({
		t,
		providerHandler: () => {
			const stream = createAssistantMessageEventStream();
			const partial = makeAssistantMessage({ text: "Starting..." });
			queueMicrotask(async () => {
				stream.push({ type: "start", partial });
				stream.push({ type: "text_delta", contentIndex: 0, delta: "Starting...", partial });
				sideStarted.resolve();
				await sideGate.promise;
				const finalMsg = makeAssistantMessage({
					text: "Starting... finished in background!",
					provider: "mock-btw",
					model: "btw-mock",
				});
				stream.push({ type: "text_delta", contentIndex: 0, delta: " finished in background!", partial: finalMsg });
				stream.push({ type: "done", reason: "stop", message: finalMsg });
				stream.end();
			});
			return stream;
		},
	});

	const run1 = session.prompt("/btw Background question");
	await sideStarted.promise;
	await waitFor(() => getActiveOverlay() !== undefined);
	getActiveOverlay()!.component.handleInput?.("\x1b");
	await run1;

	// Complete the stream while overlay is closed.
	sideGate.resolve();
	await new Promise((r) => setTimeout(r, 30));

	// Reopen with /btw resume and verify completed reply is intact.
	const run2 = session.prompt("/btw resume");
	await waitFor(() => getActiveOverlay() !== undefined);
	const resumed = getActiveOverlay()!.component.render(76).map(stripTerminalSequences).join("\n");
	assert.match(resumed, /Background question/);
	assert.match(resumed, /finished in background!/);
	getActiveOverlay()!.component.handleInput?.("\x1b");
	await run2;
});

// ============================================================================
// 6. Focus toggling (shortcuts, visual states, lifecycle, dialog isolation)
// ============================================================================

test("focus shortcut selects F6 on macOS and Alt+/ on Windows and Linux, ignoring repeats and releases", () => {
	const mac = getFocusShortcut("darwin");
	const win = getFocusShortcut("win32");
	const linux = getFocusShortcut("linux");

	assert.deepEqual(mac, { key: "f6", label: "F6" });
	assert.deepEqual(win, { key: "alt+/", label: "Alt+/" });
	assert.deepEqual(linux, { key: "alt+/", label: "Alt+/" });

	// macOS F6: legacy + Kitty press/repeat/release
	assert.equal(matchFocusShortcut("\x1b[17~", mac), "toggle");
	assert.equal(matchFocusShortcut("\x1b[17;1:1~", mac), "toggle");
	assert.equal(matchFocusShortcut("\x1b[17;1:2~", mac), "ignore");
	assert.equal(matchFocusShortcut("\x1b[17;1:3~", mac), "ignore");
	assert.equal(matchFocusShortcut("\x1b/", mac), null);

	// Windows/Linux Alt+/: legacy + Kitty press/repeat/release
	assert.equal(matchFocusShortcut("\x1b/", linux), "toggle");
	assert.equal(matchFocusShortcut("\x1b[47;3:1u", linux), "toggle");
	assert.equal(matchFocusShortcut("\x1b[47;3:2u", linux), "ignore");
	assert.equal(matchFocusShortcut("\x1b[47;3:3u", linux), "ignore");
	assert.equal(matchFocusShortcut("\x1b[17~", win), null);

	// Unrelated keys never match
	assert.equal(matchFocusShortcut("a", mac), null);
	assert.equal(matchFocusShortcut("\x1b", mac), null);
	assert.equal(matchFocusShortcut("\x1b", linux), null);
});

test("BtwOverlay updates borders, cursor visibility, and footer hints across focus states and widths", async () => {
	const [fakeCursorStart = "", fakeCursorEnd = ""] = renderFakeCursor("X").split("X");
	const taggedTheme = {
		fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
		italic: (text: string) => text,
		underline: (text: string) => text,
		inverse: (text: string) => text,
		strikethrough: (text: string) => text,
	} as unknown as Theme;

	const model = makeModel({ id: "focus-model" });
	const conv = new SideConversation({
		snapshot: blankSnapshot,
		client: {
			getModel: () => model,
			getAvailable: () => [model],
			getThinkingLevel: () => undefined,
			streamSimple: () => {
				const stream = createAssistantMessageEventStream();
				stream.push({
					type: "done",
					reason: "stop",
					message: makeAssistantMessage({ text: "Readable answer", model: model.id }),
				});
				stream.end();
				return stream;
			},
		},
	});
	await conv.submit("Visible question");

	for (const platform of ["darwin", "linux"] as const) {
		const shortcut = getFocusShortcut(platform);
		const { tui, getRenderCount } = createMockTui({ columns: 100, rows: 24 });
		const overlay = new BtwOverlay({
			tui,
			theme: taggedTheme,
			keybindings: createMockKeybindings(),
			conversation: conv,
			size: presets.medium,
			focusShortcut: shortcut,
			getModelLabel: () => model.id,
			done: () => {},
		});

		const rendersBefore = getRenderCount();
		overlay.focused = true;
		assert.equal(getRenderCount(), rendersBefore + 1);
		overlay.handleInput("d");
		overlay.handleInput("r");

		const focusedTagged = overlay.render(70).join("\n");
		assert.match(focusedTagged, /<borderAccent>╭/);
		assert.doesNotMatch(focusedTagged, /<borderMuted>/);
		assert.ok(focusedTagged.includes(CURSOR_MARKER), "focused overlay must emit hardware cursor marker");
		assert.ok(fakeCursorStart && focusedTagged.includes(fakeCursorStart), "focused overlay must emit fake cursor");

		// Footer adapts cleanly across medium (70), small (60), and narrow (50) widths without truncation.
		const plainThemeOverlay = new BtwOverlay({
			tui,
			theme: createMockTheme(),
			keybindings: createMockKeybindings(),
			conversation: conv,
			focusShortcut: shortcut,
			getModelLabel: () => model.id,
			done: () => {},
		});
		plainThemeOverlay.focused = true;
		for (const width of [70, 60, 50]) {
			const lines = plainThemeOverlay.render(width);
			const footer = stripTerminalSequences(lines.at(-2) ?? "");
			assert.ok(footer.includes(`${shortcut.label} focus`), `expected focus hint at width ${width}: ${footer}`);
			assert.ok(!footer.includes("…"), `footer should not truncate at width ${width}: ${footer}`);
			for (const line of lines) {
				assert.ok(visibleWidth(line) <= width, `width ${visibleWidth(line)} exceeded ${width}`);
			}
		}

		// Unfocused: muted border, hidden cursor, simplified footer, readable conversation content.
		overlay.focused = false;
		const unfocusedTagged = overlay.render(70).join("\n");
		assert.match(unfocusedTagged, /<borderMuted>╭/);
		assert.doesNotMatch(unfocusedTagged, /<borderAccent>/);
		assert.ok(!unfocusedTagged.includes(CURSOR_MARKER), "unfocused overlay must hide hardware cursor");
		if (fakeCursorStart) assert.ok(!unfocusedTagged.includes(fakeCursorStart), "unfocused overlay must hide fake cursor");
		if (fakeCursorEnd) assert.ok(!unfocusedTagged.includes(fakeCursorEnd));
		assert.match(unfocusedTagged, new RegExp(`${shortcut.label.replace("+", "\\+")} return to side chat`));
		assert.match(unfocusedTagged, /<text>Visible question<\/text>/);
		assert.match(unfocusedTagged, /Readable answer/);

		// Unfocused model picker also switches to muted border, hides cursor, and shows return hint.
		overlay.focused = true;
		overlay.handleInput("\x03"); // clear draft
		for (const ch of "/model\r") overlay.handleInput(ch);
		overlay.handleInput("f");
		overlay.focused = false;
		const unfocusedPicker = overlay.render(70).join("\n");
		assert.match(unfocusedPicker, /<borderMuted>╭/);
		assert.doesNotMatch(unfocusedPicker, /<borderAccent>/);
		assert.ok(!unfocusedPicker.includes(CURSOR_MARKER));
		if (fakeCursorStart) assert.ok(!unfocusedPicker.includes(fakeCursorStart));
		assert.match(unfocusedPicker, new RegExp(`${shortcut.label.replace("+", "\\+")} return to side chat`));

		plainThemeOverlay.dispose();
		overlay.dispose();
	}
	conv.dispose();
});

test("focus toggle switches between overlay and main editor while preserving draft, scroll, picker, and streaming", async (t) => {
	const shortcut = getFocusShortcut();
	const togglePress = shortcut.key === "f6" ? "\x1b[17~" : "\x1b/";
	const toggleRepeat = shortcut.key === "f6" ? "\x1b[17;1:2~" : "\x1b[47;3:2u";
	const toggleRelease = shortcut.key === "f6" ? "\x1b[17;1:3~" : "\x1b[47;3:3u";

	let sideCalls = 0;
	const streamGate = deferred<void>();
	const streamStarted = deferred<void>();
	let streamAborted = false;

	const {
		session,
		mainEditor,
		mainEditorInputs,
		sendTerminalInput,
		getFocusedComponent,
		getTerminalInputListenerCount,
		getActiveOverlay,
	} = await startPiSession({
		t,
		providerHandler: ({ options }) => {
			sideCalls++;
			const stream = createAssistantMessageEventStream();
			if (sideCalls === 1) {
				const longReply = Array.from({ length: 30 }, (_, i) => `Reply line ${i + 1}`).join("\n");
				const msg = makeAssistantMessage({ text: longReply, provider: "mock-btw", model: "btw-mock" });
				queueMicrotask(() => {
					stream.push({ type: "done", reason: "stop", message: msg });
					stream.end();
				});
				return stream;
			}
			options?.signal?.addEventListener("abort", () => {
				streamAborted = true;
			});
			const partial = makeAssistantMessage({ text: "Streaming part 1", provider: "mock-btw", model: "small" });
			queueMicrotask(async () => {
				stream.push({ type: "start", partial });
				stream.push({ type: "text_delta", contentIndex: 0, delta: "Streaming part 1", partial });
				streamStarted.resolve();
				await streamGate.promise;
				const doneMsg = makeAssistantMessage({
					text: "Streaming part 1 + part 2",
					provider: "mock-btw",
					model: "small",
				});
				stream.push({ type: "text_delta", contentIndex: 0, delta: " + part 2", partial: doneMsg });
				stream.push({ type: "done", reason: "stop", message: doneMsg });
				stream.end();
			});
			return stream;
		},
	});

	assert.equal(getTerminalInputListenerCount(), 0);
	const run = session.prompt("/btw Show long reply");
	await waitFor(() => !!getActiveOverlay()?.component.render(76).join("\n").includes("Reply line 30"));
	assert.equal(getTerminalInputListenerCount(), 1);
	assert.equal(getActiveOverlay()!.handle.isFocused(), true);

	// Scroll to top and type a draft in the side chat.
	for (let i = 0; i < 6; i++) sendTerminalInput("\x1b[5~");
	for (const ch of "side-draft") sendTerminalInput(ch);
	const view = () => getActiveOverlay()!.component.render(76).map(stripTerminalSequences).join("\n");
	assert.match(view(), /Reply line 1\b/);
	assert.match(view(), /side-draft/);

	// Toggle focus to main editor; shortcut is consumed and repeat/release do not toggle back.
	assert.equal(sendTerminalInput(togglePress).consumed, true);
	assert.equal(getActiveOverlay()!.handle.isFocused(), false);
	assert.equal(getFocusedComponent(), mainEditor);
	assert.equal(sendTerminalInput(toggleRepeat).consumed, true);
	assert.equal(sendTerminalInput(toggleRelease).consumed, true);
	assert.equal(getFocusedComponent(), mainEditor);
	assert.equal(mainEditorInputs.length, 0);

	// Overlay stays visible with unfocused footer while main editor receives keys (including Esc).
	assert.match(view(), new RegExp(`${shortcut.label.replace("+", "\\+")} return to side chat`));
	assert.equal(sendTerminalInput("x").consumed, false);
	assert.equal(sendTerminalInput("\x1b").consumed, false);
	assert.deepEqual(mainEditorInputs, ["x", "\x1b"]);
	assert.ok(getActiveOverlay(), "Esc in main editor must not close unfocused overlay");

	// Toggle focus back to overlay: draft and scroll position are preserved.
	assert.equal(sendTerminalInput(togglePress).consumed, true);
	assert.equal(getActiveOverlay()!.handle.isFocused(), true);
	assert.equal(sendTerminalInput(toggleRepeat).consumed, true);
	assert.equal(getActiveOverlay()!.handle.isFocused(), true);
	assert.match(view(), /Reply line 1\b/);
	assert.match(view(), /side-draft/);

	// Open model picker, type search query, toggle away and back: picker state stays intact.
	sendTerminalInput("\x03"); // clear draft
	for (const ch of "/model\rsm") sendTerminalInput(ch);
	assert.match(view(), /mock-btw\/small/);
	assert.equal(sendTerminalInput(togglePress).consumed, true);
	assert.equal(getFocusedComponent(), mainEditor);
	sendTerminalInput("m");
	assert.equal(mainEditorInputs.at(-1), "m");
	assert.equal(sendTerminalInput(togglePress).consumed, true);
	assert.equal(getActiveOverlay()!.handle.isFocused(), true);
	sendTerminalInput("\r"); // confirm "small" from preserved picker state
	assert.match(view(), /mock-btw\/small/);

	// Start streaming, toggle to main editor: stream continues without cancelling and renders while unfocused.
	for (const ch of "Stream while unfocused\r") sendTerminalInput(ch);
	await streamStarted.promise;
	assert.equal(sendTerminalInput(togglePress).consumed, true);
	assert.equal(getFocusedComponent(), mainEditor);
	assert.equal(streamAborted, false);
	assert.match(view(), new RegExp(`Streaming.*${shortcut.label.replace("+", "\\+")} return to side chat`));

	streamGate.resolve();
	await waitFor(() => view().includes("Streaming part 1 + part 2"));
	assert.equal(streamAborted, false);
	assert.equal(getFocusedComponent(), mainEditor);

	// Return focus and close cleanly.
	assert.equal(sendTerminalInput(togglePress).consumed, true);
	sendTerminalInput("\x1b");
	await run;
	assert.equal(getActiveOverlay(), undefined);
	assert.equal(getTerminalInputListenerCount(), 0);
});

test("focus toggle respects /btw commands while unfocused, does not steal dialog focus, and cleans up listeners", async (t) => {
	const shortcut = getFocusShortcut();
	const togglePress = shortcut.key === "f6" ? "\x1b[17~" : "\x1b/";

	const {
		session,
		notifications,
		mainEditor,
		mainEditorInputs,
		sendTerminalInput,
		getFocusedComponent,
		setFocusedComponent,
		getTerminalInputListenerCount,
		getActiveOverlay,
	} = await startPiSession({
		t,
		providerHandler: () => {
			const stream = createAssistantMessageEventStream();
			stream.push({
				type: "done",
				reason: "stop",
				message: makeAssistantMessage({ text: "ok", provider: "mock-btw", model: "btw-mock" }),
			});
			stream.end();
			return stream;
		},
	});

	// Shortcut has no effect when overlay is closed.
	assert.equal(sendTerminalInput(togglePress).consumed, false);
	assert.deepEqual(mainEditorInputs, [togglePress]);

	// Opening /btw resolves as soon as the overlay mounts so Pi's main prompt loop stays unblocked.
	await session.prompt("/btw");
	assert.ok(getActiveOverlay());
	const firstOverlay = getActiveOverlay()!.component;
	assert.equal(getTerminalInputListenerCount(), 1);

	// Unfocus overlay, run a real main-agent prompt while overlay remains visible, and check /btw size.
	assert.equal(sendTerminalInput(togglePress).consumed, true);
	assert.equal(getFocusedComponent(), mainEditor);
	await session.prompt("Main prompt while side chat stays visible");
	assert.match(JSON.stringify(session.messages), /Main prompt while side chat stays visible/);
	assert.equal(getActiveOverlay()?.component, firstOverlay);
	assert.equal(getFocusedComponent(), mainEditor);
	await session.prompt("/btw size");
	assert.match(notifications.at(-1)!.message, /columns/);
	assert.equal(getActiveOverlay()?.component, firstOverlay);
	assert.equal(getFocusedComponent(), mainEditor);

	// /btw resume refocuses the existing overlay without recreating it.
	await session.prompt("/btw resume");
	assert.equal(getActiveOverlay()?.component, firstOverlay);
	assert.equal(getActiveOverlay()?.handle.isFocused(), true);
	assert.equal(getTerminalInputListenerCount(), 1);

	// Other active Pi dialogs must not have focus stolen (both when unfocused and when interrupting focused overlay).
	const otherDialogInputs: string[] = [];
	const otherDialog: Component & { focused: boolean } = {
		focused: false,
		render: () => [],
		invalidate: () => {},
		handleInput: (data: string) => {
			otherDialogInputs.push(data);
		},
	};

	// Case 1: overlay was unfocused, then another Pi dialog opens.
	assert.equal(sendTerminalInput(togglePress).consumed, true);
	setFocusedComponent(otherDialog);
	assert.equal(sendTerminalInput(togglePress).consumed, false);
	assert.equal(getFocusedComponent(), otherDialog);
	assert.deepEqual(otherDialogInputs, [togglePress]);

	// Dialog closes back to main editor -> toggle works again.
	setFocusedComponent(mainEditor);
	assert.equal(sendTerminalInput(togglePress).consumed, true);
	assert.equal(getActiveOverlay()?.handle.isFocused(), true);

	// Case 2: overlay was focused, then another Pi dialog takes focus.
	setFocusedComponent(otherDialog);
	assert.equal(sendTerminalInput(togglePress).consumed, false);
	assert.equal(getFocusedComponent(), otherDialog);
	setFocusedComponent(mainEditor);

	// /btw fresh while overlay is open & unfocused replaces it and does not leak listeners.
	await session.prompt("/btw fresh");
	assert.ok(getActiveOverlay() && getActiveOverlay()!.component !== firstOverlay);
	assert.equal(getActiveOverlay()?.handle.isFocused(), true);
	assert.equal(getTerminalInputListenerCount(), 1);

	// Repeated close & open cycles never accumulate listeners.
	sendTerminalInput("\x1b");
	assert.equal(getActiveOverlay(), undefined);
	assert.equal(getTerminalInputListenerCount(), 0);

	await session.prompt("/btw");
	assert.ok(getActiveOverlay());
	assert.equal(getTerminalInputListenerCount(), 1);

	// session_start (new) and external disposal both clean up listeners.
	await session.extensionRunner.emit({ type: "session_start", reason: "new" });
	assert.equal(getActiveOverlay(), undefined);
	assert.equal(getTerminalInputListenerCount(), 0);

	await session.prompt("/btw");
	assert.ok(getActiveOverlay());
	assert.equal(getTerminalInputListenerCount(), 1);
	getActiveOverlay()!.component.dispose?.();
	assert.equal(getTerminalInputListenerCount(), 0);
	getActiveOverlay()!.close();
	assert.equal(getTerminalInputListenerCount(), 0);
});

// ============================================================================
// 7. /side alias
// ============================================================================

test("/side alias shares completions, conversation state, layout, focus, and non-TUI handling with /btw", async (t) => {
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tempDir, "side-profile-"));
	t.after(() => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	});

	let sideReplyCounter = 0;
	const {
		session,
		calls,
		notifications,
		mainEditor,
		sendTerminalInput,
		getFocusedComponent,
		getActiveOverlay,
	} = await startPiSession({
		t,
		providerHandler: (call) => {
			const stream = createAssistantMessageEventStream();
			const isSide = call.options?.disableContinuation === true;
			const text = isSide ? `Side reply #${++sideReplyCounter}` : "Main reply about Redis";
			const msg = makeAssistantMessage({ text, provider: "mock-btw", model: "btw-mock" });
			queueMicrotask(() => {
				stream.push({ type: "start", partial: msg });
				stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: msg });
				stream.push({ type: "done", reason: "stop", message: msg });
				stream.end();
			});
			return stream;
		},
	});

	const btwCmd = session.extensionRunner.getCommand("btw");
	const sideCmd = session.extensionRunner.getCommand("side");
	assert.ok(btwCmd, "/btw command must be registered");
	assert.ok(sideCmd, "/side command must be registered");
	assert.match(sideCmd.description ?? "", /\/btw/);

	// Completions match before any conversation exists.
	for (const prefix of ["", "re", "size ", "size m", "pos tr", "position top-r", "why"]) {
		assert.deepEqual(
			await sideCmd.getArgumentCompletions?.(prefix),
			await btwCmd.getArgumentCompletions?.(prefix),
			`completions should match for prefix ${JSON.stringify(prefix)}`,
		);
	}

	await session.prompt("We use Redis for caching.");
	const mainEntriesBefore = session.sessionManager.getEntries().length;

	// /side <question> snapshots main context and submits, staying isolated from main session.
	await session.prompt("/side Why Redis?");
	await waitFor(() => !!getActiveOverlay()?.component.render(76).join("\n").includes("Side reply #1"));
	assert.match(calls[1]!.reference, /We use Redis for caching\./);
	assert.deepEqual(calls[1]!.userTexts, ["Why Redis?"]);

	// Completions dynamically reflect hasPrevious=true on both commands.
	assert.deepEqual(
		await sideCmd.getArgumentCompletions?.("re"),
		await btwCmd.getArgumentCompletions?.("re"),
	);
	assert.match((await sideCmd.getArgumentCompletions?.("re"))?.[0]?.description ?? "", /Reopen/);

	// Unfocus overlay, then /side resume refocuses the existing overlay without recreating it.
	const existingOverlay = getActiveOverlay()!.component;
	const togglePress = getFocusShortcut().key === "f6" ? "\x1b[17~" : "\x1b/";
	assert.equal(sendTerminalInput(togglePress).consumed, true);
	assert.equal(getFocusedComponent(), mainEditor);
	await session.prompt("/side resume");
	assert.equal(getActiveOverlay()?.component, existingOverlay);
	assert.equal(getActiveOverlay()?.handle.isFocused(), true);

	// Close with Esc and resume via /btw resume to verify shared conversation state.
	sendTerminalInput("\x1b");
	assert.equal(getActiveOverlay(), undefined);

	await session.prompt("/btw resume");
	assert.ok(getActiveOverlay());
	const resumedViaBtw = getActiveOverlay()!.component.render(76).map(stripTerminalSequences).join("\n");
	assert.match(resumedViaBtw, /Why Redis\?/);
	assert.match(resumedViaBtw, /Side reply #1/);
	sendTerminalInput("\x1b");

	// Start via /btw and resume via /side resume.
	await session.prompt("/btw Follow-up topic");
	await waitFor(() => !!getActiveOverlay()?.component.render(76).join("\n").includes("Side reply #2"));
	sendTerminalInput("\x1b");

	await session.prompt("/side resume");
	const resumedViaSide = getActiveOverlay()!.component.render(76).map(stripTerminalSequences).join("\n");
	assert.match(resumedViaSide, /Follow-up topic/);
	assert.match(resumedViaSide, /Side reply #2/);
	sendTerminalInput("\x1b");

	// /side fresh skips inherited context.
	await session.prompt("/side fresh Clean question");
	await waitFor(() => !!getActiveOverlay()?.component.render(76).join("\n").includes("Side reply #3"));
	assert.equal(calls[3]!.reference, "");
	assert.deepEqual(calls[3]!.userTexts, ["Clean question"]);
	sendTerminalInput("\x1b");

	// /side size and /side pos share persistent layout with /btw and use /side in error messages.
	await session.prompt("/side size large");
	assert.match(notifications.at(-1)!.message, /large · 100 columns × 80%/);
	await session.prompt("/btw size");
	assert.match(notifications.at(-1)!.message, /large · 100 columns × 80%/);

	await session.prompt("/side pos br");
	assert.match(notifications.at(-1)!.message, /bottom-right/);
	await session.prompt("/btw position");
	assert.match(notifications.at(-1)!.message, /bottom-right/);

	await session.prompt("/side size 2 101");
	assert.equal(notifications.at(-1)?.type, "error");
	assert.match(notifications.at(-1)!.message, /Use \/side size/);

	await session.prompt("/side position 105 5");
	assert.equal(notifications.at(-1)?.type, "error");
	assert.match(notifications.at(-1)!.message, /Use \/side position/);

	// Main session remains completely untouched.
	assert.equal(session.sessionManager.getEntries().length, mainEntriesBefore);

	// Non-TUI mode warns cleanly with /side.
	const rpcSession = await startPiSession({
		t,
		providerHandler: () => createAssistantMessageEventStream(),
		mode: "rpc",
	});
	await rpcSession.session.prompt("/side hello");
	assert.equal(rpcSession.notifications.length, 1);
	assert.equal(rpcSession.notifications[0]?.type, "warning");
	assert.match(rpcSession.notifications[0]?.message ?? "", /Side chat \(\/side\) requires interactive TUI mode/);
});

