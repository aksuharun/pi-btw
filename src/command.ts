import type { AutocompleteItem } from "@earendil-works/pi-tui";

import { presets, describeSize, positions, type Setting } from "./layout.ts";

export type ParsedBtwCommand =
	| { action: Setting; value: string }
	| { action: "new" | "fresh"; question?: string }
	| { action: "resume" | "compact" | "inject" | "summarize" }
	| { action: "save"; title?: string }
	| { action: "history" }
	| { action: "copy"; all: boolean }
	| { action: "clear"; scope: "current" | "all" };

/**
 * Parse `/btw` (and `/side`) command arguments.
 *
 * - `/btw`            -> start a fresh, empty ephemeral side conversation
 * - `/btw resume`     -> reopen the previous in-memory side conversation (or start fresh if none exists)
 * - `/btw fresh`      -> start without main conversation or project context
 * - `/btw save [name]`-> save the current side conversation (with optional custom title)
 * - `/btw history`    -> browse saved side conversations for the current project
 * - `/btw clear`      -> clear/delete the current side conversation
 * - `/btw clear all`  -> delete all saved side conversations for the current project
 * - `/btw <question>` -> start a fresh ephemeral side conversation and submit `<question>`
 */
export function parseBtwCommand(args: string): ParsedBtwCommand {
	const trimmed = args.trim();
	if (!trimmed) {
		return { action: "new" };
	}
	if (trimmed === "fresh") return { action: "fresh" };
	if (/^fresh\s/.test(trimmed)) return { action: "fresh", question: trimmed.slice(5).trim() };
	if (trimmed === "resume" || trimmed === "compact" || trimmed === "inject" || trimmed === "summarize") {
		return { action: trimmed };
	}
	if (trimmed === "save") return { action: "save" };
	if (/^save\s/.test(trimmed)) return { action: "save", title: trimmed.slice(4).trim() };
	if (trimmed === "history") return { action: "history" };
	if (trimmed === "copy") return { action: "copy", all: false };
	if (/^copy\s+all$/.test(trimmed)) return { action: "copy", all: true };
	if (trimmed === "clear") return { action: "clear", scope: "current" };
	if (/^clear\s+all$/.test(trimmed)) return { action: "clear", scope: "all" };
	if (/^size(?:\s|$)/.test(trimmed)) return { action: "size", value: trimmed.slice(4).trim() };
	const position = /^(?:pos|position)(?:\s+([\s\S]*))?$/.exec(trimmed);
	if (position) return { action: "position", value: position[1] ?? "" };
	return { action: "new", question: trimmed };
}

export function getBtwCompletions({
	argumentPrefix,
	hasPrevious,
}: {
	argumentPrefix: string;
	hasPrevious: boolean;
}): AutocompleteItem[] | null {
	const prefix = argumentPrefix.toLowerCase();
	const position = /^(pos|position)\s+(.*)$/.exec(prefix);
	if (position) {
		const [, command, query = ""] = position;
		const matches: AutocompleteItem[] = positions
			.filter(({ name, short }) => name.startsWith(query) || short.startsWith(query))
			.map(({ name, short }) => ({
				label: name,
				description: short,
				value: command + " " + (query && short.startsWith(query) ? short : name),
			}));
		if ("reset".startsWith(query)) matches.push({ label: "reset", value: command + " reset" });
		return matches.length ? matches : null;
	}
	if (/^(clear|copy)\s/.test(prefix)) {
		const copy = prefix.startsWith("copy");
		const item: AutocompleteItem = {
			value: copy ? "copy all" : "clear all",
			label: "all",
			description: copy ? "Copy all completed side exchanges" : "Delete all saved side conversations for this project",
		};
		return item.value.startsWith(prefix) ? [item] : null;
	}
	const items = /^size\s/.test(prefix)
		? [
				...Object.entries(presets).map(([label, size]) => ({
					value: "size " + label,
					label,
					description: describeSize(size),
				})),
				{ value: "size reset", label: "reset", description: "Restore medium" },
			]
		: [
				{
					value: "resume",
					label: "resume",
					description: hasPrevious
						? "Reopen the previous side conversation"
						: "Start a side conversation (no previous chat yet)",
				},
				{ value: "fresh", label: "fresh", description: "Start without main conversation or project context" },
				{ value: "save", label: "save", description: "Persist the current side conversation (optional title)" },
				{ value: "history", label: "history", description: "Browse saved side conversations for this project" },
				{ value: "compact", label: "compact", description: "Condense side context, keeping the transcript" },
				{ value: "inject", label: "inject", description: "Share completed exchanges with the next main turn" },
				{ value: "summarize", label: "summarize", description: "Share a summary with the next main turn" },
				{ value: "copy", label: "copy", description: "Copy the latest reply or 'copy all' for the conversation" },
				{ value: "clear", label: "clear", description: "Clear current side chat (or 'clear all' for project)" },
				{ value: "size", label: "size", description: "Show or change overlay size" },
				{ value: "position", label: "position", description: "Show or change overlay position (pos)" },
			];
	const matches = items.filter((item) => item.value.startsWith(prefix));
	return matches.length ? matches : null;
}
