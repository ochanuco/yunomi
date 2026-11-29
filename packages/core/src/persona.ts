import * as v from "valibot";
import {
	type ConversationExample,
	conversationExampleSchema,
} from "./partner-profile.ts";

/** Langfuse の prompt として配る人格。本文は描画済みで、会話例はターンごとに選ぶので本文と分けて持つ。 */
export type PersonaContent = {
	text: string;
	examples: readonly ConversationExample[];
};

// キー順を固定する。hash が記述順に依存しないようにするため。
const canonicalJson = (value: unknown): string =>
	JSON.stringify(value, (_, x: unknown) =>
		x && typeof x === "object" && !Array.isArray(x)
			? Object.fromEntries(
					Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
				)
			: x,
	);

/**
 * 人格の中身の hash。CI はこれが前の版と違うときだけ Langfuse に新しい版を作り、trace は同梱の版で話したときも
 * これで中身を特定する。Node と Workers の両方で同じ値になるよう Web Crypto で計算する。
 */
export const personaHash = async (content: PersonaContent): Promise<string> => {
	const bytes = new TextEncoder().encode(
		canonicalJson({ text: content.text, examples: content.examples }),
	);
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return [...new Uint8Array(digest)]
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("")
		.slice(0, 12);
};

/** Langfuse の Text Prompt `persona/<partner_id>` の応答。境界で検査する。 */
export const personaPromptSchema = v.object({
	name: v.string(),
	version: v.pipe(v.number(), v.integer()),
	type: v.literal("text"),
	prompt: v.pipe(v.string(), v.nonEmpty()),
	config: v.object({
		schema_version: v.literal(1),
		persona_hash: v.pipe(v.string(), v.nonEmpty()),
		source_commit: v.pipe(v.string(), v.nonEmpty()),
		examples: v.array(conversationExampleSchema),
	}),
});

export type PersonaPrompt = v.InferOutput<typeof personaPromptSchema>;
