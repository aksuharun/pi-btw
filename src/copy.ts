import { copyToClipboard } from "@earendil-works/pi-coding-agent";
import type { SideTurn } from "./context.ts";

export function formatTranscript(turns: readonly Pick<SideTurn, "question" | "answer">[]): string {
	return turns.map(({ question, answer }) => `User: ${question}\n\nAssistant: ${answer}`).join("\n\n---\n\n");
}

export async function copySideChat(
	turns: readonly SideTurn[],
	all: boolean,
	write = copyToClipboard,
): Promise<{ text: string; tone: "info" | "warning" | "error" }> {
	const completed = turns.filter((turn) => turn.status === "complete");
	if (!completed.length) return { text: "No completed side replies to copy.", tone: "warning" };

	const text = all
		? formatTranscript(completed)
		: completed.at(-1)!.answer;
	try {
		await write(text);
		return { text: all ? "Copied side conversation." : "Copied latest side reply.", tone: "info" };
	} catch (error) {
		return { text: error instanceof Error ? error.message : "Clipboard unavailable.", tone: "error" };
	}
}
