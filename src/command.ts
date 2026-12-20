import type { AutocompleteItem } from "@earendil-works/pi-tui";

export type ParsedBtwCommand = { action: "new"; question?: string } | { action: "resume" };

/**
 * Parse `/btw` command arguments.
 *
 * - `/btw`            -> start a fresh, empty side conversation
 * - `/btw resume`     -> reopen the previous side conversation (or start fresh if none exists)
 * - `/btw <question>` -> start a fresh side conversation and submit `<question>`
 */
export function parseBtwCommand(args: string): ParsedBtwCommand {
	const trimmed = args.trim();
	if (!trimmed) {
		return { action: "new" };
	}
	if (trimmed === "resume") {
		return { action: "resume" };
	}
	return { action: "new", question: trimmed };
}

/**
 * Offer tab-completion for the `resume` subcommand when the user has not
 * already started typing a multi-word question.
 */
export function getBtwCompletions({
	argumentPrefix,
	hasPrevious,
}: {
	argumentPrefix: string;
	hasPrevious: boolean;
}): AutocompleteItem[] | null {
	if (/\s/.test(argumentPrefix)) {
		return null;
	}
	const prefix = argumentPrefix.toLowerCase();
	if (!"resume".startsWith(prefix)) {
		return null;
	}
	return [
		{
			value: "resume",
			label: "resume",
			description: hasPrevious
				? "Reopen the previous side conversation"
				: "Start a side conversation (no previous chat yet)",
		},
	];
}
