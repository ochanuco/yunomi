import { describe, expect, it } from "vitest";
import { personaHash } from "./persona.ts";

const example = {
	id: "plain-hello",
	scene: "plain" as const,
	turns: [{ speaker: "other" as const, text: "こんにちは" }],
};

describe("personaHash", () => {
	it("同じ中身なら、キーの並びによらず同じ 12 桁になる", async () => {
		const a = await personaHash({ text: "本文", examples: [example] });
		const b = await personaHash({
			examples: [
				{ turns: example.turns, scene: example.scene, id: example.id },
			],
			text: "本文",
		});
		expect(a).toMatch(/^[0-9a-f]{12}$/);
		expect(b).toBe(a);
	});

	it("本文か会話例が変われば変わる", async () => {
		const base = await personaHash({ text: "本文", examples: [example] });
		expect(await personaHash({ text: "本文2", examples: [example] })).not.toBe(
			base,
		);
		expect(await personaHash({ text: "本文", examples: [] })).not.toBe(base);
	});
});
