import { renderPersona } from "@yunomi/conversation";
import { type PartnerProfile, personaHash } from "@yunomi/core";
import * as v from "valibot";
import { personaPromptName } from "./persona-source.ts";
import { SYNC_LABEL } from "./persona-sync.ts";

export const PROMOTE_LABEL = "production";

export type LangfuseApiConfig = {
	url: string;
	publicKey: string;
	secretKey: string;
	accessClientId: string;
	accessClientSecret: string;
	fetch?: typeof fetch;
};

export type PromoteCandidate =
	| { ok: true; name: string; version: number; personaHash: string }
	| { ok: false; name: string; reason: string };

const developmentSchema = v.object({
	version: v.number(),
	config: v.object({ persona_hash: v.string() }),
});

const headers = (c: LangfuseApiConfig) => ({
	authorization: `Basic ${btoa(`${c.publicKey}:${c.secretKey}`)}`,
	"CF-Access-Client-Id": c.accessClientId,
	"CF-Access-Client-Secret": c.accessClientSecret,
});

const promptUrl = (c: LangfuseApiConfig, name: string, path = "") =>
	new URL(`/api/public/v2/prompts/${encodeURIComponent(name)}${path}`, c.url);

/**
 * development の版を昇格の候補にする。Tier 2 はこの checkout の人格で回すので、
 * 候補の中身がこの checkout と同じ（人格の hash が一致する）ときだけ認める。
 */
export const findCandidate = async (
	config: LangfuseApiConfig,
	profile: PartnerProfile,
): Promise<PromoteCandidate> => {
	const name = personaPromptName(profile.partner_id);
	const url = promptUrl(config, name);
	url.searchParams.set("label", SYNC_LABEL);
	const res = await (config.fetch ?? fetch)(url, {
		headers: headers(config),
		redirect: "manual",
	});
	if (!res.ok) {
		await res.body?.cancel();
		return {
			ok: false,
			name,
			reason: `development の版を読めない (${res.status})`,
		};
	}
	const parsed = v.safeParse(developmentSchema, await res.json());
	if (!parsed.success) {
		return {
			ok: false,
			name,
			reason: "development の版の config が想定と違う",
		};
	}
	const local = await personaHash({
		text: renderPersona(profile),
		examples: profile.examples,
	});
	if (parsed.output.config.persona_hash !== local) {
		return {
			ok: false,
			name,
			reason: `development の版（hash ${parsed.output.config.persona_hash}）がこの checkout の人格（hash ${local}）と違う。sync-persona の完了を待つか、main の最新で回し直す`,
		};
	}
	return {
		ok: true,
		name,
		version: parsed.output.version,
		personaHash: local,
	};
};

/** 指定の版に production の label を付ける。Langfuse は label を 1 つの版にしか置かないので、前の版からは外れる。 */
export const promote = async (
	config: LangfuseApiConfig,
	name: string,
	version: number,
): Promise<{ ok: true } | { ok: false; reason: string }> => {
	const res = await (config.fetch ?? fetch)(
		promptUrl(config, name, `/versions/${version}`),
		{
			method: "PATCH",
			headers: { ...headers(config), "content-type": "application/json" },
			redirect: "manual",
			body: JSON.stringify({ newLabels: [PROMOTE_LABEL] }),
		},
	);
	await res.body?.cancel();
	return res.ok ? { ok: true } : { ok: false, reason: `PATCH ${res.status}` };
};
