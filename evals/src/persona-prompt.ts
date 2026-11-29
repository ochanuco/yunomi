import { type PersonaPrompt, personaPromptSchema } from "@yunomi/core";
import * as v from "valibot";

export type LangfuseConnection = {
	url: string;
	publicKey: string;
	secretKey: string;
	accessClientId: string;
	accessClientSecret: string;
};

export type PromptSelector = { label: string } | { version: number };

const ENV_KEYS = [
	"LANGFUSE_URL",
	"LANGFUSE_PUBLIC_KEY",
	"LANGFUSE_SECRET_KEY",
	"LANGFUSE_ACCESS_CLIENT_ID",
	"LANGFUSE_ACCESS_CLIENT_SECRET",
] as const;

/** 足りない変数があれば、その名前を返す。 */
export const langfuseConnection = (
	env: Record<string, string | undefined>,
):
	| { ok: true; value: LangfuseConnection }
	| { ok: false; missing: string[] } => {
	const missing = ENV_KEYS.filter((k) => !env[k]);
	if (missing.length > 0) return { ok: false, missing };
	const e = env as Record<(typeof ENV_KEYS)[number], string>;
	return {
		ok: true,
		value: {
			url: e.LANGFUSE_URL,
			publicKey: e.LANGFUSE_PUBLIC_KEY,
			secretKey: e.LANGFUSE_SECRET_KEY,
			accessClientId: e.LANGFUSE_ACCESS_CLIENT_ID,
			accessClientSecret: e.LANGFUSE_ACCESS_CLIENT_SECRET,
		},
	};
};

/** Langfuse から人格の版を label か版の番号で読む。 */
export const fetchPersonaPrompt = async (
	conn: LangfuseConnection,
	partnerId: string,
	selector: PromptSelector,
	doFetch: typeof fetch = fetch,
): Promise<
	{ ok: true; value: PersonaPrompt } | { ok: false; error: string }
> => {
	const url = new URL(
		`/api/public/v2/prompts/${encodeURIComponent(`persona/${partnerId}`)}`,
		conn.url,
	);
	if ("label" in selector) url.searchParams.set("label", selector.label);
	else url.searchParams.set("version", String(selector.version));
	let res: Response;
	try {
		res = await doFetch(url, {
			headers: {
				authorization: `Basic ${btoa(`${conn.publicKey}:${conn.secretKey}`)}`,
				"CF-Access-Client-Id": conn.accessClientId,
				"CF-Access-Client-Secret": conn.accessClientSecret,
			},
			redirect: "manual",
		});
	} catch (e) {
		return { ok: false, error: e instanceof Error ? e.message : String(e) };
	}
	if (!res.ok) {
		await res.body?.cancel();
		return { ok: false, error: `status ${res.status}` };
	}
	const parsed = v.safeParse(personaPromptSchema, await res.json());
	return parsed.success
		? { ok: true, value: parsed.output }
		: { ok: false, error: "人格の prompt の形が想定と違う" };
};
