import { renderPersona } from "@yunomi/conversation";
import { personaHash } from "@yunomi/core";
import { yukarinProfile } from "@yunomi/partner-yukarin";
import { describe, expect, it } from "vitest";
import {
	findCandidate,
	type LangfuseApiConfig,
	promote,
} from "../src/persona-promote.ts";

type Call = { method: string; url: URL; body: unknown };

const fakeLangfuse = (respond: (call: Call) => Response) => {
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

const config = (fetchFn: typeof fetch): LangfuseApiConfig => ({
	url: "https://langfuse.example.com",
	publicKey: "pk-lf-test",
	secretKey: "sk-lf-test",
	accessClientId: "access-id.access",
	accessClientSecret: "access-secret",
	fetch: fetchFn,
});

const localHash = () =>
	personaHash({
		text: renderPersona(yukarinProfile),
		examples: yukarinProfile.examples,
	});

describe("findCandidate", () => {
	it("development の版の中身がこの checkout と同じなら、その版を候補にする", async () => {
		const hash = await localHash();
		const lf = fakeLangfuse(() =>
			Response.json({ version: 5, config: { persona_hash: hash } }),
		);
		expect(await findCandidate(config(lf.fetchFn), yukarinProfile)).toEqual({
			ok: true,
			name: "persona/yukarin",
			version: 5,
			personaHash: hash,
		});
		expect(lf.calls[0]?.url.pathname).toBe(
			"/api/public/v2/prompts/persona%2Fyukarin",
		);
		expect(lf.calls[0]?.url.searchParams.get("label")).toBe("development");
	});

	it("中身が違えば候補にしない", async () => {
		const lf = fakeLangfuse(() =>
			Response.json({ version: 5, config: { persona_hash: "other" } }),
		);
		const c = await findCandidate(config(lf.fetchFn), yukarinProfile);
		expect(c.ok).toBe(false);
	});

	it("development の版を読めなければ候補にしない", async () => {
		const lf = fakeLangfuse(() => new Response("not found", { status: 404 }));
		expect(
			await findCandidate(config(lf.fetchFn), yukarinProfile),
		).toMatchObject({ ok: false, reason: expect.stringContaining("404") });
	});
});

describe("promote", () => {
	it("指定の版に production の label を付ける", async () => {
		const lf = fakeLangfuse(() => Response.json({ version: 5 }));
		expect(await promote(config(lf.fetchFn), "persona/yukarin", 5)).toEqual({
			ok: true,
		});
		const call = lf.calls[0];
		expect(call?.method).toBe("PATCH");
		expect(call?.url.pathname).toBe(
			"/api/public/v2/prompts/persona%2Fyukarin/versions/5",
		);
		expect(call?.body).toEqual({ newLabels: ["production"] });
	});

	it("付け替えに失敗したら失敗を返す", async () => {
		const lf = fakeLangfuse(() => new Response("forbidden", { status: 403 }));
		expect(await promote(config(lf.fetchFn), "persona/yukarin", 5)).toEqual({
			ok: false,
			reason: "PATCH 403",
		});
	});
});
