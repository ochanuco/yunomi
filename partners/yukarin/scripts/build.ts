import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type PartnerProfile, partnerProfileSchema } from "@yunomi/core";
import * as v from "valibot";
import { parse } from "yaml";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

export const loadProfile = (): PartnerProfile => {
	const read = (p: string) => readFileSync(join(root, p), "utf8");
	const raw = parse(read("profile.yaml")) as Record<string, unknown>;
	return v.parse(partnerProfileSchema, {
		...raw,
		identity: {
			official: read("identity/official.md"),
			fanon: read("identity/fanon.md"),
			yunomi: read("identity/yunomi.md"),
		},
		examples: (parse(read("examples.yaml")) as { examples: unknown }).examples,
	});
};

export const generatedPath = join(root, "src/generated/profile.ts");

export const renderGenerated = (): string => {
	const profile = loadProfile();
	return `// 自動生成: pnpm --filter @yunomi/partner-yukarin gen
import type { PartnerProfile } from "@yunomi/core";

export const yukarinProfile: PartnerProfile = ${JSON.stringify(profile, null, "\t")};
`;
};
