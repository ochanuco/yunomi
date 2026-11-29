import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PartnerId, PartnerProfile } from "@yunomi/core";
import * as akarin from "@yunomi/partner-akarin";
import * as yukarin from "@yunomi/partner-yukarin";
import { scenariosDir } from "./scenario.ts";

export type EvalPartner = {
	profile: PartnerProfile;
	scenariosDir: string;
};

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** パートナーごとの人格とシナリオ。シナリオは呼び名や話し方が人格ごとに違うので、パートナーごとに持つ。 */
export const EVAL_PARTNERS: Record<PartnerId, EvalPartner> = {
	yukarin: {
		profile: yukarin.yukarinProfile,
		scenariosDir,
	},
	akarin: {
		profile: akarin.akarinProfile,
		scenariosDir: join(root, "scenarios-akarin"),
	},
};
