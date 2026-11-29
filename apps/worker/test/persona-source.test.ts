import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { LangfuseConfig } from "../src/langfuse.ts";
import {
	PersonaSource,
	type PersonaSourceOptions,
	type ResolvedPersona,
} from "../src/persona-source.ts";
import { partnerStub } from "./helpers.ts";

const bundled: ResolvedPersona = {
	text: "## 同梱の人格",
	examples: [],
	ref: {
		source: "bundled",
		name: "persona/yukarin",
		version: null,
		label: null,
		personaHash: "bundledhash0",
	},
};

const example = {
	id: "plain-hello",
	scene: "plain",
	turns: [
		{ speaker: "other", text: "こんにちは" },
		{ speaker: "partner", text: "こんにちは。" },
	],
};

const promptBody = (version: number, text = `## 取得した人格 v${version}`) => ({
	id: "p1",
	name: "persona/yukarin",
	version,
	type: "text",
	prompt: text,
	labels: ["production"],
	config: {
		schema_version: 1,
		persona_hash: `hash${version}`,
		source_commit: "abc123",
		examples: [example],
	},
});

type Call = { url: URL; headers: Headers };

const fakePrompts = (respond: () => Promise<Response>) => {
	const calls: Call[] = [];
	const fetchFn = (async (input, init) => {
		calls.push({
			url: new URL(String(input)),
			headers: new Headers(init?.headers),
		});
		return respond();
	}) as typeof fetch;
	return { calls, fetchFn };
};

const config = (
	fetchFn: typeof fetch,
	environment = "production",
): LangfuseConfig => ({
	url: "https://langfuse.example.com",
	publicKey: "pk-lf-test",
	secretKey: "sk-lf-test",
	accessClientId: "access-id.access",
	accessClientSecret: "access-secret",
	environment,
	fetch: fetchFn,
});

/** DO の storage（migration 済み）を借りて PersonaSource を作る。 */
const withSource = async <T>(
	name: string,
	over: Partial<PersonaSourceOptions>,
	run: (
		source: PersonaSource,
		clock: { t: number },
		tasks: Promise<void>[],
	) => Promise<T>,
): Promise<T> => {
	const stub = partnerStub(name);
	return runInDurableObject(stub, async (_o, state) => {
		const clock = { t: 1_000_000 };
		const tasks: Promise<void>[] = [];
		const source = new PersonaSource({
			partnerId: "yukarin",
			bundled,
			sql: state.storage.sql,
			langfuse: null,
			now: () => clock.t,
			background: (t) => tasks.push(t),
			ttlMs: 60_000,
			...over,
		});
		return run(source, clock, tasks);
	});
};

describe("PersonaSource", () => {
	it("Langfuse の設定が無ければ同梱の版だけを使い、取りに行かない", async () => {
		await withSource("persona-none", {}, async (source, _clock, tasks) => {
			expect(source.current()).toBe(bundled);
			expect(tasks).toHaveLength(0);
		});
	});

	it("初回は同梱の版で答え、裏で取り直した版を次から使う", async () => {
		const lf = fakePrompts(async () => Response.json(promptBody(3)));
		await withSource(
			"persona-first",
			{ langfuse: config(lf.fetchFn) },
			async (source, _clock, tasks) => {
				expect(source.current()).toBe(bundled);
				expect(tasks).toHaveLength(1);
				await Promise.all(tasks);

				const got = source.current();
				expect(got.text).toBe("## 取得した人格 v3");
				expect(got.examples).toEqual([example]);
				expect(got.ref).toEqual({
					source: "langfuse",
					name: "persona/yukarin",
					version: 3,
					label: "production",
					personaHash: "hash3",
				});

				const call = lf.calls[0];
				expect(call?.url.pathname).toBe(
					"/api/public/v2/prompts/persona%2Fyukarin",
				);
				expect(call?.url.searchParams.get("label")).toBe("production");
				expect(call?.headers.get("authorization")).toBe(
					`Basic ${btoa("pk-lf-test:sk-lf-test")}`,
				);
				expect(call?.headers.get("cf-access-client-id")).toBe(
					"access-id.access",
				);
			},
		);
	});

	it("dev では development の label を取る", async () => {
		const lf = fakePrompts(async () => Response.json(promptBody(1)));
		await withSource(
			"persona-dev",
			{ langfuse: config(lf.fetchFn, "development") },
			async (source) => {
				await source.refresh();
				expect(lf.calls[0]?.url.searchParams.get("label")).toBe("development");
				expect(source.current().ref.label).toBe("development");
			},
		);
	});

	it("保持の時間のあいだは取り直さず、過ぎたら取り直す", async () => {
		let version = 1;
		const lf = fakePrompts(async () => Response.json(promptBody(version)));
		await withSource(
			"persona-ttl",
			{ langfuse: config(lf.fetchFn) },
			async (source, clock, tasks) => {
				await source.refresh();
				version = 2;
				clock.t += 59_000;
				expect(source.current().ref.version).toBe(1);
				expect(tasks).toHaveLength(0);

				clock.t += 2_000;
				// 取り直しが終わるまでは前の版で答える。
				expect(source.current().ref.version).toBe(1);
				await Promise.all(tasks);
				expect(source.current().ref.version).toBe(2);
			},
		);
	});

	it("取れない・形が違う版は採用せず、前の正しい版を使い続ける", async () => {
		let respond: () => Promise<Response> = async () =>
			Response.json(promptBody(1));
		const lf = fakePrompts(() => respond());
		await withSource(
			"persona-bad",
			{ langfuse: config(lf.fetchFn) },
			async (source, clock) => {
				await source.refresh();

				respond = async () => Response.json({ ...promptBody(2), type: "chat" });
				clock.t += 61_000;
				await source.refresh();
				expect(source.current().ref.version).toBe(1);

				respond = async () => new Response("forbidden", { status: 403 });
				clock.t += 61_000;
				await source.refresh();
				expect(source.current().ref.version).toBe(1);

				respond = async () => {
					throw new TypeError("network");
				};
				clock.t += 61_000;
				await source.refresh();
				expect(source.current().ref.version).toBe(1);
			},
		);
	});

	it("失敗が続いても、取りに行くのは保持の時間に一度だけ", async () => {
		const lf = fakePrompts(async () => new Response("down", { status: 503 }));
		await withSource(
			"persona-throttle",
			{ langfuse: config(lf.fetchFn) },
			async (source, clock, tasks) => {
				source.current();
				await Promise.all(tasks);
				source.current();
				clock.t += 30_000;
				source.current();
				await Promise.all(tasks);
				expect(lf.calls).toHaveLength(1);

				clock.t += 31_000;
				source.current();
				await Promise.all(tasks);
				expect(lf.calls).toHaveLength(2);
				expect(source.current()).toBe(bundled);
			},
		);
	});

	it("DO が起き直しても、storage に残した最後の版で答える", async () => {
		const ok = fakePrompts(async () => Response.json(promptBody(4)));
		const down = fakePrompts(async () => new Response("down", { status: 503 }));
		const stub = partnerStub("persona-restart");
		await runInDurableObject(stub, async (_o, state) => {
			const make = (fetchFn: typeof fetch, environment = "production") =>
				new PersonaSource({
					partnerId: "yukarin",
					bundled,
					sql: state.storage.sql,
					langfuse: config(fetchFn, environment),
					now: () => 1_000_000,
					background: () => {},
				});
			await make(ok.fetchFn).refresh();

			const restarted = make(down.fetchFn);
			const got = restarted.current();
			expect(got.ref.version).toBe(4);
			expect(got.examples).toEqual([example]);

			// 環境の label が違えば、残した行は使わない。
			expect(make(down.fetchFn, "development").current()).toBe(bundled);
		});
	});
});
