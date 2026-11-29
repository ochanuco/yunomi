import {
	type ConversationExample,
	conversationExampleSchema,
	type PersonaContent,
} from "@yunomi/core";
import * as v from "valibot";
import { LANGFUSE_TIMEOUT_MS, type LangfuseConfig } from "./langfuse.ts";

export type PersonaRef = {
	source: "langfuse" | "bundled";
	name: string;
	/** Langfuse の prompt の版。同梱の版は null。 */
	version: number | null;
	label: string | null;
	personaHash: string;
};

export type ResolvedPersona = PersonaContent & { ref: PersonaRef };

// 取得は裏で走るので、短くしてもターンの遅延は増えない。label の付け替えはこの時間のあとの次のターンから効く。
export const PERSONA_TTL_MS = 60_000;

export const personaPromptName = (partnerId: string): string =>
	`persona/${partnerId}`;

export const personaLabel = (environment: string): string =>
	environment === "production" ? "production" : "development";

const personaConfigSchema = v.object({
	schema_version: v.literal(1),
	persona_hash: v.pipe(v.string(), v.nonEmpty()),
	source_commit: v.pipe(v.string(), v.nonEmpty()),
	examples: v.array(conversationExampleSchema),
});

const promptResponseSchema = v.object({
	name: v.string(),
	version: v.pipe(v.number(), v.integer()),
	type: v.literal("text"),
	prompt: v.pipe(v.string(), v.nonEmpty()),
	config: personaConfigSchema,
});

const storedExamplesSchema = v.array(conversationExampleSchema);

type Held = { persona: ResolvedPersona; fetchedAt: number };

type StoredRow = {
	name: string;
	version: number;
	label: string;
	text: string;
	examples: string;
	persona_hash: string;
	fetched_at: number;
};

export type PersonaSourceOptions = {
	partnerId: string;
	bundled: ResolvedPersona;
	sql: SqlStorage;
	/** null（設定が欠けている、local、テスト）なら取りに行かず、同梱の版だけを使う。 */
	langfuse: LangfuseConfig | null;
	now: () => number;
	background: (task: Promise<void>) => void;
	ttlMs?: number;
};

/**
 * Partner の人格を、メモリ、DO の storage（最後に取れた正しい版）、同梱の版の順で返す。
 * ターンは Langfuse を待たない。保持が古ければ裏で取り直し、取れなければ前の版を使い続ける。
 */
export class PersonaSource {
	readonly #o: PersonaSourceOptions;
	readonly #name: string;
	readonly #label: string | null;
	#held: Held | null = null;
	#storedLoaded = false;
	#lastAttemptAt = Number.NEGATIVE_INFINITY;
	#refreshing: Promise<void> | null = null;

	constructor(opts: PersonaSourceOptions) {
		this.#o = opts;
		this.#name = personaPromptName(opts.partnerId);
		this.#label = opts.langfuse
			? personaLabel(opts.langfuse.environment)
			: null;
	}

	current(): ResolvedPersona {
		if (!this.#held && !this.#storedLoaded) {
			this.#storedLoaded = true;
			this.#held = this.#loadStored();
		}
		this.#maybeRefresh();
		return this.#held?.persona ?? this.#o.bundled;
	}

	/** 取り直しを待つ。テストと、取り直しを確かめたい呼び手のため。 */
	async refresh(): Promise<void> {
		if (!this.#refreshing) {
			this.#lastAttemptAt = this.#o.now();
			this.#refreshing = this.#fetch().finally(() => {
				this.#refreshing = null;
			});
		}
		await this.#refreshing;
	}

	#maybeRefresh(): void {
		if (!this.#o.langfuse || this.#refreshing) return;
		const ttl = this.#o.ttlMs ?? PERSONA_TTL_MS;
		const now = this.#o.now();
		// 失敗が続いても、取りに行くのは ttl に一度だけにする。
		if (now - this.#lastAttemptAt < ttl) return;
		if (this.#held && now - this.#held.fetchedAt < ttl) return;
		this.#o.background(this.refresh());
	}

	async #fetch(): Promise<void> {
		const config = this.#o.langfuse;
		const label = this.#label;
		if (!config || !label) return;
		const url = new URL(
			`/api/public/v2/prompts/${encodeURIComponent(this.#name)}`,
			config.url,
		);
		url.searchParams.set("label", label);
		try {
			const res = await (config.fetch ?? fetch)(url, {
				headers: {
					authorization: `Basic ${btoa(`${config.publicKey}:${config.secretKey}`)}`,
					"CF-Access-Client-Id": config.accessClientId,
					"CF-Access-Client-Secret": config.accessClientSecret,
				},
				// Access の認証に落ちたときの login への redirect を追わない。
				redirect: "manual",
				signal: AbortSignal.timeout(config.timeoutMs ?? LANGFUSE_TIMEOUT_MS),
			});
			if (!res.ok) {
				await res.body?.cancel();
				console.warn("persona fetch rejected", {
					status: res.status,
					name: this.#name,
					label,
				});
				return;
			}
			const parsed = v.safeParse(promptResponseSchema, await res.json());
			if (!parsed.success) {
				console.warn("persona prompt has unexpected shape", {
					name: this.#name,
					label,
					issue: parsed.issues[0]?.message,
				});
				return;
			}
			const p = parsed.output;
			const fetchedAt = this.#o.now();
			const persona: ResolvedPersona = {
				text: p.prompt,
				examples: p.config.examples,
				ref: {
					source: "langfuse",
					name: p.name,
					version: p.version,
					label,
					personaHash: p.config.persona_hash,
				},
			};
			this.#held = { persona, fetchedAt };
			this.#store(persona, label, fetchedAt);
		} catch (e) {
			console.warn("persona fetch failed", {
				error: e instanceof Error ? e.name : String(e),
				name: this.#name,
				label,
			});
		}
	}

	#loadStored(): Held | null {
		const row = this.#o.sql
			.exec<StoredRow>(
				"SELECT name, version, label, text, examples, persona_hash, fetched_at FROM persona_prompt WHERE id = 1",
			)
			.toArray()[0];
		// 環境の label や prompt の名前が変わった後の行は使わない。
		if (!row || row.name !== this.#name || row.label !== this.#label)
			return null;
		let raw: unknown;
		try {
			raw = JSON.parse(row.examples);
		} catch {
			return null;
		}
		const examples = v.safeParse(storedExamplesSchema, raw);
		if (!examples.success) return null;
		return {
			persona: {
				text: row.text,
				examples: examples.output as ConversationExample[],
				ref: {
					source: "langfuse",
					name: row.name,
					version: row.version,
					label: row.label,
					personaHash: row.persona_hash,
				},
			},
			fetchedAt: row.fetched_at,
		};
	}

	#store(persona: ResolvedPersona, label: string, fetchedAt: number): void {
		this.#o.sql.exec(
			`INSERT INTO persona_prompt (id, name, version, label, text, examples, persona_hash, fetched_at)
			VALUES (1, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (id) DO UPDATE SET name = excluded.name, version = excluded.version, label = excluded.label,
				text = excluded.text, examples = excluded.examples, persona_hash = excluded.persona_hash, fetched_at = excluded.fetched_at`,
			persona.ref.name,
			persona.ref.version,
			label,
			persona.text,
			JSON.stringify(persona.examples),
			persona.ref.personaHash,
			fetchedAt,
		);
	}
}
