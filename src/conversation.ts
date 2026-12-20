import type { ScopedModel } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import {
	cleanupSessionResources,
	clampThinkingLevel,
	getSupportedThinkingLevels,
	contentText,
	type Api,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	type Context,
	type Model,
	type ModelsSimpleStreamOptions,
	type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import { buildSideRequestContext, replyLimit, type MainContextSnapshot, type SideTurn } from "./context.ts";

const FAILED_QUESTION_PREVIEW = 4096;

export interface SideModelClient {
	getModel(): Model<Api> | undefined;
	getAvailable?(): Model<Api>[];
	getScopedModels?(): readonly ScopedModel[];
	getThinkingLevel(): ModelThinkingLevel | undefined;
	streamSimple(
		model: Model<Api>,
		context: Context,
		options?: ModelsSimpleStreamOptions,
	): AssistantMessageEventStream;
}

interface TurnEvent {
	turn: SideTurn;
	event: AssistantMessageEvent;
}

function finishTurn({
	turn,
	event,
}: {
	turn: SideTurn;
	event: Extract<AssistantMessageEvent, { type: "done" }>;
}): void {
	const { api, provider, model, timestamp, content, stopReason } = event.message;
	turn.answer = contentText(content, "\n\n") || turn.answer;
	if (event.reason !== "stop" || stopReason !== "stop") {
		throw new Error(
			`Incomplete reply (${event.reason === "stop" ? stopReason : event.reason}). Not included in follow-ups.`,
		);
	}
	if (!turn.answer.trim()) throw new Error("The model returned an empty reply.");
	turn.source = { api, provider, model, timestamp };
	turn.status = "complete";
}

function applyText({
	turn,
	event,
}: {
	turn: SideTurn;
	event: Extract<AssistantMessageEvent, { type: "text_delta" | "text_end" }>;
}): void {
	const text = contentText(event.partial.content, "\n\n");
	turn.answer = text || (event.type === "text_delta" ? turn.answer + event.delta : turn.answer || event.content);
}

function providerError(message?: string): string {
	return message?.trim() || "Model request failed.";
}

function applyEvent({ turn, event }: TurnEvent): void {
	switch (event.type) {
		case "text_delta":
		case "text_end":
			applyText({ turn, event });
			break;
		case "thinking_delta":
			turn.thinking += event.delta;
			break;
		case "done":
			finishTurn({ turn, event });
			break;
		case "error":
			turn.answer ||= contentText(event.error.content, "\n\n");
			if (event.reason !== "aborted") throw new Error(providerError(event.error.errorMessage));
			turn.status = "aborted";
	}
}

export class SideConversation {
	readonly id = randomUUID();
	readonly snapshot: MainContextSnapshot | null;
	draft = "";

	private readonly client: SideModelClient;
	private readonly history: SideTurn[] = [];
	private readonly listeners = new Set<() => void>();
	private active: AbortController | undefined;
	private disposed = false;

	constructor({ snapshot, client }: { snapshot: MainContextSnapshot | null; client: SideModelClient }) {
		this.snapshot = snapshot;
		this.client = client;
	}

	get turns(): readonly SideTurn[] {
		return this.history;
	}

	private pinned?: Model<Api>;
	private sideThinking?: ModelThinkingLevel;

	private effectiveThinking(model: Model<Api>): ModelThinkingLevel {
		return clampThinkingLevel(model, this.sideThinking ?? this.client.getThinkingLevel() ?? "off");
	}

	get thinkingLevel(): ModelThinkingLevel | undefined {
		const model = this.pinned ?? this.client.getModel();
		return model?.reasoning ? this.effectiveThinking(model) : undefined;
	}

	cycleThinking(): boolean {
		const model = this.pinned ?? this.client.getModel();
		if (!model?.reasoning) return false;
		const levels = getSupportedThinkingLevels(model);
		if (levels.length < 2) return false;
		const index = levels.indexOf(this.effectiveThinking(model));
		this.sideThinking = levels[(index + 1) % levels.length];
		return true;
	}

	get pinnedLabel(): string | undefined {
		return this.pinned && `${this.pinned.provider}/${this.pinned.id}`;
	}

	availableModels(): Model<Api>[] {
		return this.client.getAvailable?.() ?? [];
	}

	selectModel(model?: Model<Api>): void {
		this.pinned = model;
		this.sideThinking = undefined;
	}

	private cycleChoices(): readonly ScopedModel[] {
		const available = this.availableModels();
		const scoped = this.client.getScopedModels?.();
		if (!scoped?.length) return available.map((model) => ({ model }));
		// Keep the session's order. An unavailable scope must not silently select a different provider.
		return scoped.filter(({ model }) => available.some((m) => m.provider === model.provider && m.id === model.id));
	}

	cycleModel(direction: 1 | -1): boolean {
		const choices = this.cycleChoices();
		if (!choices.length) return false;
		const current = this.pinned ?? this.client.getModel();
		const index = choices.findIndex(
			({ model }) => model.provider === current?.provider && model.id === current.id,
		);
		const start = index < 0 && direction < 0 ? 0 : index;
		const next = choices[(start + direction + choices.length) % choices.length]!;
		this.selectModel(next.model);
		this.sideThinking = next.thinkingLevel;
		return true;
	}

	private resolveModel(): Model<Api> | undefined {
		const pinned = this.pinned;
		if (!pinned) return this.client.getModel();
		const selected = this.availableModels().find((m) => m.provider === pinned.provider && m.id === pinned.id);
		if (!selected) throw new Error("Side model unavailable. Choose another with /model.");
		return selected;
	}

	get isStreaming(): boolean {
		return !!this.active;
	}

	get isDisposed(): boolean {
		return this.disposed;
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private notify(): void {
		for (const listener of this.listeners) listener();
	}

	private request({ turn, signal }: { turn: SideTurn; signal: AbortSignal }): AssistantMessageEventStream {
		const model = this.resolveModel();
		if (!model) throw new Error("No model selected. Choose a model with /model first.");
		const context = buildSideRequestContext({
			snapshot: this.snapshot,
			priorTurns: this.history,
			question: turn.question,
			timestamp: turn.timestamp,
			model,
		});
		const level = this.effectiveThinking(model);
		return this.client.streamSimple(model, context, {
			signal,
			sessionId: this.id,
			disableContinuation: true,
			maxTokens: replyLimit(model),
			...(model.reasoning && level && level !== "off" ? { reasoning: level } : {}),
		});
	}

	private async streamTurn({ turn, signal }: { turn: SideTurn; signal: AbortSignal }): Promise<void> {
		for await (const event of this.request({ turn, signal })) {
			if (signal.aborted) return;
			applyEvent({ turn, event });
			if (turn.status !== "streaming") return;
			this.notify();
		}
		if (!signal.aborted) throw new Error("Model stream ended before the reply finished.");
	}

	async submit(rawQuestion: string): Promise<SideTurn | undefined> {
		const question = rawQuestion.trim();
		if (!question || this.disposed || this.active) return undefined;
		const turn: SideTurn = {
			id: this.history.length + 1,
			question,
			answer: "",
			thinking: "",
			status: "streaming",
			timestamp: Date.now(),
		};
		this.history.push(turn);
		const controller = new AbortController();
		this.active = controller;
		try {
			this.notify();
			await this.streamTurn({ turn, signal: controller.signal });
		} catch (error) {
			if (!controller.signal.aborted) {
				turn.status = "error";
				if (turn.question.length > FAILED_QUESTION_PREVIEW) {
					turn.question = turn.question.slice(0, FAILED_QUESTION_PREVIEW) + "\n[Failed question shortened]";
				}
				turn.errorMessage = error instanceof Error ? error.message : String(error);
			}
		} finally {
			if (this.active === controller) {
				this.active = undefined;
				this.notify();
			}
		}
		return turn;
	}

	cancelActiveRequest(): boolean {
		if (!this.active) return false;
		const controller = this.active;
		this.active = undefined;
		const turn = this.history.at(-1);
		if (turn?.status === "streaming") turn.status = "aborted";
		controller.abort();
		this.notify();
		return true;
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.listeners.clear();
		this.cancelActiveRequest();
		cleanupSessionResources(this.id);
	}
}
