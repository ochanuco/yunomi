import { akarinProfile } from "@yunomi/partner-akarin";
import { yukarinProfile } from "@yunomi/partner-yukarin";
import { syncPersona } from "../src/persona-sync.ts";

const required = [
	"LANGFUSE_URL",
	"LANGFUSE_PUBLIC_KEY",
	"LANGFUSE_SECRET_KEY",
	"LANGFUSE_ACCESS_CLIENT_ID",
	"LANGFUSE_ACCESS_CLIENT_SECRET",
	"GITHUB_SHA",
] as const;
const missing = required.filter((k) => !process.env[k]);
if (missing.length > 0) {
	console.error(`未設定: ${missing.join(", ")}`);
	process.exit(2);
}
const env = process.env as Record<(typeof required)[number], string>;

let failed = false;
for (const profile of [yukarinProfile, akarinProfile]) {
	const r = await syncPersona(
		{
			url: env.LANGFUSE_URL,
			publicKey: env.LANGFUSE_PUBLIC_KEY,
			secretKey: env.LANGFUSE_SECRET_KEY,
			accessClientId: env.LANGFUSE_ACCESS_CLIENT_ID,
			accessClientSecret: env.LANGFUSE_ACCESS_CLIENT_SECRET,
			sourceCommit: env.GITHUB_SHA,
		},
		profile,
	).catch((e: unknown) => ({
		name: `persona/${profile.partner_id}`,
		action: "failed" as const,
		reason: e instanceof Error ? e.message : String(e),
	}));
	if (r.action === "failed") {
		failed = true;
		console.error(`${r.name}: 失敗 (${r.reason})`);
	} else if (r.action === "created") {
		console.log(`${r.name}: v${r.version} を作った (hash ${r.personaHash})`);
	} else {
		console.log(`${r.name}: 変わっていない (hash ${r.personaHash})`);
	}
}
process.exitCode = failed ? 1 : 0;
