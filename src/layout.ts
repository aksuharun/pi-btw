import { mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export interface OverlaySize {
	width: number;
	height: number;
}

export const presets = {
	small: { width: 60, height: 50 },
	medium: { width: 70, height: 60 },
	large: { width: 100, height: 80 },
};

export function parseSize(value: string): OverlaySize | undefined {
	if (value === "s") return presets.small;
	if (value === "m") return presets.medium;
	if (value === "l") return presets.large;
	if (Object.hasOwn(presets, value)) return presets[value as keyof typeof presets];
	const match = /^(\d+)\s+(\d+)%?$/.exec(value);
	if (!match) return;
	const width = Number(match[1]),
		height = Number(match[2]);
	if (width >= 50 && width <= 500 && height >= 30 && height <= 100) return { width, height };
}

export function describeSize(size: OverlaySize): string {
	const preset = Object.entries(presets).find(([, s]) => s.width === size.width && s.height === size.height);
	return `${preset?.[0] ?? "custom"} · ${size.width} columns × ${size.height}% height`;
}

type Position = readonly [number, number];
const rows = [
	["top-left", "top-center-left", "top", "top-center-right", "top-right"],
	["upper-far-left", "upper-left", "upper-center", "upper-right", "upper-far-right"],
	["left", "center-left", "center", "center-right", "right"],
	["lower-far-left", "lower-left", "lower-center", "lower-right", "lower-far-right"],
	["bottom-left", "bottom-center-left", "bottom", "bottom-center-right", "bottom-right"],
];
export const positions = rows.flatMap((row, y) =>
	row.map((name, x) => {
		const short = name
			.split("-")
			.map((word) => word[0])
			.join("");
		return { name, short, point: [x * 25, y * 25] as Position };
	}),
);

const defaultPosition = [50, 35] as const;
export function parsePosition(value: string): Position | undefined {
	const preset = positions.find((p) => p.name === value || p.short === value);
	if (preset) return preset.point;
	const match = /^(\d+)%?\s+(\d+)%?$/.exec(value);
	if (!match) return;
	const x = Number(match[1]),
		y = Number(match[2]);
	if (x <= 100 && y <= 100) return [x, y];
}

function describePosition([x, y]: Position) {
	const preset = positions.find(({ point }) => point[0] === x && point[1] === y);
	const name = preset && `${preset.name} (${preset.short})`;
	return `${name ?? (x === 50 && y === 35 ? "default" : "custom")} · horizontal ${x}% · vertical ${y}%`;
}

export type Setting = "size" | "position";
function pathFor(setting: Setting) {
	return join(getAgentDir(), `pi-btw-${setting}.txt`);
}

function readSetting(setting: Setting) {
	try {
		return readFileSync(pathFor(setting), "utf8").trim();
	} catch {
		return "";
	}
}

export function loadLayout() {
	return {
		size: parseSize(readSetting("size")) ?? presets.medium,
		position: parsePosition(readSetting("position")) ?? defaultPosition,
	};
}

export function configureLayout(setting: Setting, value: string, command = "/btw"): string {
	if (value === "reset") rmSync(pathFor(setting), { force: true });
	else if (value) {
		if (setting === "size" && !parseSize(value))
			throw new Error(
				`Use ${command} size small|medium|large|reset or ${command} size <columns: 50–500> <height: 30–100%>.`,
			);
		if (setting === "position" && !parsePosition(value))
			throw new Error(
				`Use ${command} position <preset>, reset, or two percentages from 0 to 100 (horizontal then vertical).`,
			);
		mkdirSync(getAgentDir(), { recursive: true });
		writeFileSync(pathFor(setting), value.replace(/\s+/g, " ") + "\n", { mode: 0o600 });
	}
	const layout = loadLayout();
	return setting === "size" ? describeSize(layout.size) : describePosition(layout.position);
}
