import { renderPersona } from "@yunomi/conversation";
import { type PartnerProfile, personaHash } from "@yunomi/core";
import * as v from "valibot";
import { personaPromptName } from "./persona-source.ts";

/** CI が新しい版に付ける label。production への付け替えは昇格の手順だけが行う。 */
export const SYNC_LABEL = "development";

export type PersonaSyncConfig = {
	url: string;
	publicKey: string;
	secretKey: string;
	accessClientId: string;
	accessClientSecret: string;
	/** 同期元の commit。版から Git の元のファイルと README の出典へ辿れるよう config に残す。 */
	sourceCommit: string;
	fetch?: typeof fetch;
};

export type PersonaSyncOutcome =
	| {
			partnerId: string;
			name: string;
			action: "unchanged";
			personaHash: string;
	  }
	| {
			partnerId: string;
			name: string;
			action: "created";
			personaHash: string;
			version: number;
	  }
	| { partnerId: string; name: string; action: "failed"; reason: string };

const latestSchema = v.object({
	config: v.object({ persona_hash: v.string() }),
});

const createdSchema = v.object({ version: v.number() });

/**
 * Partner の人格を描画し、development の版と中身が違うときだけ Langfuse に新しい版を作る。
 * 設定値だけが変わった commit では版を増やさない。
 */
export const syncPersona = async (
	config: PersonaSyncConfig,
	profile: PartnerProfile,
): Promise<PersonaSyncOutcome> => {
	const partnerId = profile.partner_id;
	const name = personaPromptName(partnerId);
	const content = {
		text: renderPersona(profile),
		examples: profile.examples,
	};
	const hash = await personaHash(content);
	const doFetch = config.fetch ?? fetch;
	const headers = {
		authorization: `Basic ${btoa(`${config.publicKey}:${config.secretKey}`)}`,
		"CF-Access-Client-Id": config.accessClientId,
		"CF-Access-Client-Secret": config.accessClientSecret,
	};
	const failed = (reason: string): PersonaSyncOutcome => ({
		partnerId,
		name,
		action: "failed",
		reason,
	});

	const latestUrl = new URL(
		`/api/public/v2/prompts/${encodeURIComponent(name)}`,
		config.url,
	);
	latestUrl.searchParams.set("label", SYNC_LABEL);
	const latest = await doFetch(latestUrl, { headers, redirect: "manual" });
	if (latest.ok) {
		const parsed = v.safeParse(latestSchema, await latest.json());
		if (parsed.success && parsed.output.config.persona_hash === hash) {
			return { partnerId, name, action: "unchanged", personaHash: hash };
		}
	} else {
		await latest.body?.cancel();
		if (latest.status !== 404) return failed(`GET ${latest.status}`);
	}

	const created = await doFetch(new URL("/api/public/v2/prompts", config.url), {
		method: "POST",
		headers: { ...headers, "content-type": "application/json" },
		redirect: "manual",
		body: JSON.stringify({
			name,
			type: "text",
			prompt: content.text,
			config: {
				schema_version: 1,
				persona_hash: hash,
				source_commit: config.sourceCommit,
				examples: content.examples,
			},
			labels: [SYNC_LABEL],
			commitMessage: `sync ${config.sourceCommit}`,
		}),
	});
	if (!created.ok) {
		await created.body?.cancel();
		return failed(`POST ${created.status}`);
	}
	const body = v.safeParse(createdSchema, await created.json());
	if (!body.success) return failed("POST の応答に version が無い");
	return {
		partnerId,
		name,
		action: "created",
		personaHash: hash,
		version: body.output.version,
	};
};
