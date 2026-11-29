import { renderPersona } from "@yunomi/conversation";
import { personaHash } from "@yunomi/core";
import { yukarinProfile } from "@yunomi/partner-yukarin";
import { describe, expect, it } from "vitest";
import { type PersonaSyncConfig, syncPersona } from "../src/persona-sync.ts";

type Call = { method: string; url: URL; body: unknown };

const fakeLangfuse = (
	respond: (call: Call) => Response | Promise<Response>,
) => {
	const calls: Call[] = [];
	const fetchFn = (async (input, init) => {
		const call = {
			method: init?.method ?? "GET",
			url: new URL(String(input)),
			body: init?.body ? JSON.parse(String(init.body)) : undefined,
		};
		calls.push(call);
		return respond(call);
	}) as typeof fetch;
	return { calls, fetchFn };
};

const config = (fetchFn: typeof fetch): PersonaSyncConfig => ({
	url: "https://langfuse.example.com",
	publicKey: "pk-lf-test",
	secretKey: "sk-lf-test",
	accessClientId: "access-id.access",
	accessClientSecret: "access-secret",
	sourceCommit: "abc123",
	fetch: fetchFn,
});

const currentHash = () =>
	personaHash({
		text: renderPersona(yukarinProfile),
		examples: yukarinProfile.examples,
	});

describe("syncPersona", () => {
	it("まだ版が無ければ、development を付けて作る", async () => {
		const lf = fakeLangfuse((c) =>
			c.method === "GET"
				? new Response("not found", { status: 404 })
				: Response.json({ version: 1 }, { status: 201 }),
		);
		const r = await syncPersona(config(lf.fetchFn), yukarinProfile);
		expect(r).toEqual({
			partnerId: "yukarin",
			name: "persona/yukarin",
			action: "created",
			personaHash: await currentHash(),
			version: 1,
		});
		const get = lf.calls[0];
		expect(get?.url.pathname).toBe("/api/public/v2/prompts/persona%2Fyukarin");
		expect(get?.url.searchParams.get("label")).toBe("development");
		const post = lf.calls[1];
		expect(post?.method).toBe("POST");
		expect(post?.url.pathname).toBe("/api/public/v2/prompts");
		expect(post?.body).toMatchObject({
			name: "persona/yukarin",
			type: "text",
			prompt: renderPersona(yukarinProfile),
			labels: ["development"],
			config: {
				schema_version: 1,
				persona_hash: await currentHash(),
				source_commit: "abc123",
				examples: yukarinProfile.examples,
			},
		});
	});

	it("development の版と中身が同じなら作らない", async () => {
		const hash = await currentHash();
		const lf = fakeLangfuse(() =>
			Response.json({ version: 3, config: { persona_hash: hash } }),
		);
		const r = await syncPersona(config(lf.fetchFn), yukarinProfile);
		expect(r.action).toBe("unchanged");
		expect(lf.calls).toHaveLength(1);
	});

	it("中身が違えば新しい版を作る", async () => {
		const lf = fakeLangfuse((c) =>
			c.method === "GET"
				? Response.json({ version: 3, config: { persona_hash: "old" } })
				: Response.json({ version: 4 }, { status: 201 }),
		);
		const r = await syncPersona(config(lf.fetchFn), yukarinProfile);
		expect(r).toMatchObject({ action: "created", version: 4 });
	});

	it("読めない・書けないときは失敗として返す", async () => {
		const denied = fakeLangfuse(
			() => new Response("forbidden", { status: 403 }),
		);
		expect(
			await syncPersona(config(denied.fetchFn), yukarinProfile),
		).toMatchObject({
			action: "failed",
			reason: "GET 403",
		});

		const readOnly = fakeLangfuse((c) =>
			c.method === "GET"
				? new Response("not found", { status: 404 })
				: new Response("forbidden", { status: 403 }),
		);
		expect(
			await syncPersona(config(readOnly.fetchFn), yukarinProfile),
		).toMatchObject({
			action: "failed",
			reason: "POST 403",
		});
	});
});
