import { isKeyRelease, isKeyRepeat, matchesKey, type KeyId } from "@earendil-works/pi-tui";

export interface FocusShortcut {
	readonly key: KeyId;
	readonly label: string;
}

export type FocusShortcutMatch = "toggle" | "ignore" | null;

export function getFocusShortcut(platform: NodeJS.Platform = process.platform): FocusShortcut {
	return platform === "darwin" ? { key: "f6", label: "F6" } : { key: "alt+/", label: "Alt+/" };
}

export function matchFocusShortcut(
	data: string,
	shortcut: FocusShortcut = getFocusShortcut(),
): FocusShortcutMatch {
	if (!matchesKey(data, shortcut.key)) return null;
	if (isKeyRelease(data) || isKeyRepeat(data)) return "ignore";
	return "toggle";
}
