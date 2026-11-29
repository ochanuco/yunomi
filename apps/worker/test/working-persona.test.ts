import { runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { renderPersona } from "@yunomi/conversation";
import { yukarinProfile } from "@yunomi/partner-yukarin";
import { describe, expect, it } from "vitest";
import { PersonaSource } from "../src/persona-source.ts";
import { partnerStub } from "./helpers.ts";

const working = { "x-yunomi-dev-caller": "working" };
const url = (partnerId: string) =>
	`http://localhost/v1/partners/${partnerId}/working/persona`;
const read = (
	partnerId = "yukarin",
	headers: Record<string, string> = working,
) => exports.default.fetch(new Request(url(partnerId), { headers }));

type PersonaBody = {
	partner_id: string;
	text: string;
	examples: unknown[];
	prompt: {
		source: string;
		name: string;
		version: number | null;
		label: string | null;
		persona_hash: string;
	};
};

describe("人格の口", () => {
	it("Langfuse の版が無ければ、同梱の版を枠なしで返す", async () => {
		const res = await read();
		expect(res.status).toBe(200);
		const body = (await res.json()) as PersonaBody;
		expect(body.partner_id).toBe("yukarin");
		expect(body.text).toBe(renderPersona(yukarinProfile));
		expect(body.text).not.toContain("あなたは");
		expect(body.examples).toEqual(yukarinProfile.examples);
		expect(body.prompt).toMatchObject({
			source: "bundled",
			name: "persona/yukarin",
			version: null,
			label: null,
		});
		expect(body.prompt.persona_hash).toMatch(/^[0-9a-f]{12}$/);
	});

	it("Talking が Langfuse の版を使っていれば、その版を返す", async () => {
		const stub = partnerStub("yukarin");
		await runInDurableObject(stub, async (o, state) => {
			o.persona = new PersonaSource({
				partnerId: "yukarin",
				bundled: o.persona.current(),
				sql: state.storage.sql,
				langfuse: {
					url: "https://langfuse.example.com",
					publicKey: "pk",
					secretKey: "sk",
					accessClientId: "id",
					accessClientSecret: "secret",
					environment: "production",
					fetch: (async () =>
						Response.json({
							name: "persona/yukarin",
							version: 4,
							type: "text",
							prompt: "## Langfuse の人格",
							config: {
								schema_version: 1,
								persona_hash: "abcdef012345",
								source_commit: "abc123",
								examples: [],
							},
						})) as typeof fetch,
				},
				now: () => Date.now(),
				background: () => {},
			});
			await o.persona.refresh();
		});
		const body = (await (await read()).json()) as PersonaBody;
		expect(body.text).toBe("## Langfuse の人格");
		expect(body.prompt).toEqual({
			source: "langfuse",
			name: "persona/yukarin",
			version: 4,
			label: "production",
			persona_hash: "abcdef012345",
		});
	});

	it("working 以外の呼び手は 403、知らない Partner は 404、GET 以外は 405", async () => {
		expect(
			(await read("yukarin", { "x-yunomi-dev-caller": "gateway" })).status,
		).toBe(403);
		expect((await read("nobody")).status).toBe(404);
		const post = await exports.default.fetch(
			new Request(url("yukarin"), { method: "POST", headers: working }),
		);
		expect(post.status).toBe(405);
	});
});
