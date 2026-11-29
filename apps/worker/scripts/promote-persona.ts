import { appendFileSync } from "node:fs";
import type { PartnerProfile } from "@yunomi/core";
import { akarinProfile } from "@yunomi/partner-akarin";
import { yukarinProfile } from "@yunomi/partner-yukarin";
import { findCandidate, promote } from "../src/persona-promote.ts";
import { personaPromptName } from "../src/persona-source.ts";

// 使い方:
//   node scripts/promote-persona.ts check <partner>             development の版がこの checkout と同じかを確かめ、version を出す
//   node scripts/promote-persona.ts promote <partner> <version> その版に production の label を付ける
const PROFILES: Record<string, PartnerProfile> = {
	yukarin: yukarinProfile,
	akarin: akarinProfile,
};

const [command, partnerId, versionArg] = process.argv
	.slice(2)
	.filter((a) => a !== "--");
const profile = partnerId ? PROFILES[partnerId] : undefined;
if (!profile || (command !== "check" && command !== "promote")) {
	console.error(
		"使い方: promote-persona.ts check <partner> | promote <partner> <version>",
	);
	process.exit(2);
}

const required = [
	"LANGFUSE_URL",
	"LANGFUSE_PUBLIC_KEY",
	"LANGFUSE_SECRET_KEY",
	"LANGFUSE_ACCESS_CLIENT_ID",
	"LANGFUSE_ACCESS_CLIENT_SECRET",
] as const;
const missing = required.filter((k) => !process.env[k]);
if (missing.length > 0) {
	console.error(`未設定: ${missing.join(", ")}`);
	process.exit(2);
}
const env = process.env as Record<(typeof required)[number], string>;
const config = {
	url: env.LANGFUSE_URL,
	publicKey: env.LANGFUSE_PUBLIC_KEY,
	secretKey: env.LANGFUSE_SECRET_KEY,
	accessClientId: env.LANGFUSE_ACCESS_CLIENT_ID,
	accessClientSecret: env.LANGFUSE_ACCESS_CLIENT_SECRET,
};

if (command === "check") {
	const c = await findCandidate(config, profile);
	if (!c.ok) {
		console.error(`${c.name}: ${c.reason}`);
		process.exit(1);
	}
	console.log(
		`${c.name}: development は v${c.version} (hash ${c.personaHash})`,
	);
	if (process.env.GITHUB_OUTPUT) {
		appendFileSync(process.env.GITHUB_OUTPUT, `version=${c.version}\n`);
	}
} else {
	const version = Number(versionArg);
	if (!Number.isInteger(version) || version < 1) {
		console.error("version は 1 以上の整数");
		process.exit(2);
	}
	const name = personaPromptName(profile.partner_id);
	const r = await promote(config, name, version);
	if (!r.ok) {
		console.error(`${name}: 失敗 (${r.reason})`);
		process.exit(1);
	}
	console.log(`${name}: v${version} を production にした`);
}
