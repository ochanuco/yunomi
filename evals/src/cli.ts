import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { renderPersona } from "@yunomi/conversation";
import {
	DEFAULT_PARTNER_ID,
	isPartnerId,
	PARTNER_IDS,
	type PartnerId,
	type PersonaContent,
	personaHash,
} from "@yunomi/core";
import { ClaudeProvider, type Env, type LLMProvider } from "@yunomi/llm";
import { EVAL_PARTNERS } from "./partners.ts";
import { fetchPersonaPrompt, langfuseConnection } from "./persona-prompt.ts";
import { loadScenarios } from "./scenario.ts";
import { formatSummary, runTier2, type Tier2Options } from "./tier2.ts";

export const defaultOutDir = join(
	dirname(fileURLToPath(import.meta.url)),
	"../out",
);

type ResolvedPersona = {
	personaHash: string;
	persona?: PersonaContent;
	prompt: Tier2Options["prompt"];
};

/**
 * --prompt-label か --prompt-version があれば Langfuse の人格の版で回す。無ければ同梱の版。
 * 読めないときは null を返し、呼び手は引数の誤りとして終える。
 */
const resolvePersona = async (
	values: { "prompt-label"?: string; "prompt-version"?: string },
	partnerId: PartnerId,
	deps: CliDeps,
	log: (m: string) => void,
): Promise<ResolvedPersona | null> => {
	const label = values["prompt-label"];
	const versionArg = values["prompt-version"];
	const name = `persona/${partnerId}`;
	if (label === undefined && versionArg === undefined) {
		const { profile } = EVAL_PARTNERS[partnerId];
		return {
			personaHash: await personaHash({
				text: renderPersona(profile),
				examples: profile.examples,
			}),
			prompt: { source: "bundled", name, version: null, label: null },
		};
	}
	if (label !== undefined && versionArg !== undefined) {
		log("--prompt-label と --prompt-version はどちらか 1 つ");
		return null;
	}
	const version = versionArg === undefined ? undefined : Number(versionArg);
	if (version !== undefined && (!Number.isInteger(version) || version < 1)) {
		log("--prompt-version は 1 以上の整数");
		return null;
	}
	const conn = langfuseConnection(deps.env);
	if (!conn.ok) {
		log(`Langfuse の接続情報が未設定: ${conn.missing.join(", ")}`);
		return null;
	}
	const r = await fetchPersonaPrompt(
		conn.value,
		partnerId,
		version === undefined ? { label: label as string } : { version },
		deps.fetch,
	);
	if (!r.ok) {
		log(`${name} を読めない: ${r.error}`);
		return null;
	}
	log(
		`${name} v${r.value.version}（hash ${r.value.config.persona_hash}）で回す`,
	);
	return {
		personaHash: r.value.config.persona_hash,
		persona: { text: r.value.prompt, examples: r.value.config.examples },
		prompt: {
			source: "langfuse",
			name: r.value.name,
			version: r.value.version,
			label: label ?? null,
		},
	};
};

export type CliDeps = {
	/** テストでは Fake を返す。実行時の既定は ClaudeProvider。 */
	createProvider: (apiKey: string) => LLMProvider;
	env: Record<string, string | undefined>;
	/** テストが Langfuse を差し替える。 */
	fetch?: typeof fetch;
	outDir?: string;
	scenariosDir?: string;
	now?: () => Date;
	log?: (msg: string) => void;
};

export const defaultDeps = (
	env: Record<string, string | undefined>,
): CliDeps => ({
	createProvider: (apiKey) => new ClaudeProvider({ apiKey, timeoutMs: 60_000 }),
	env,
});

const parseEnv = (s: string): Env | null =>
	s === "development" || s === "production" ? s : null;

/** 終了コードを返す。--strict で閾値違反があるとき、または引数・認証の誤りのとき 0 以外。 */
export const main = async (argv: string[], deps: CliDeps): Promise<number> => {
	const log = deps.log ?? ((m: string) => console.log(m));
	let values: {
		samples?: string;
		env?: string;
		strict?: boolean;
		scenario?: string[];
		partner?: string;
		"prompt-label"?: string;
		"prompt-version"?: string;
	};
	try {
		({ values } = parseArgs({
			args: argv,
			options: {
				samples: { type: "string" },
				env: { type: "string" },
				strict: { type: "boolean" },
				scenario: { type: "string", multiple: true },
				partner: { type: "string" },
				"prompt-label": { type: "string" },
				"prompt-version": { type: "string" },
			},
		}));
	} catch (e) {
		log(`引数が不正: ${(e as Error).message}`);
		return 2;
	}

	const samples = Number(values.samples ?? 5);
	if (!Number.isInteger(samples) || samples < 1) {
		log("--samples は 1 以上の整数");
		return 2;
	}
	const env = parseEnv(values.env ?? "development");
	if (!env) {
		log("--env は development か production");
		return 2;
	}
	const partnerId = values.partner ?? DEFAULT_PARTNER_ID;
	if (!isPartnerId(partnerId)) {
		log(`--partner は ${PARTNER_IDS.join(" か ")}`);
		return 2;
	}
	const partner = EVAL_PARTNERS[partnerId];
	const apiKey = deps.env.ANTHROPIC_API_KEY;
	if (!apiKey) {
		log("ANTHROPIC_API_KEY が未設定");
		return 2;
	}

	let scenarios = loadScenarios(
		deps.scenariosDir ?? partner.scenariosDir,
		partner.profile,
	);
	if (values.scenario?.length) {
		const want = new Set(values.scenario);
		scenarios = scenarios.filter((s) => want.has(s.id));
		const missing = [...want].filter(
			(id) => !scenarios.some((s) => s.id === id),
		);
		if (missing.length > 0) {
			log(`未知のシナリオ id: ${missing.join(", ")}`);
			return 2;
		}
	}

	const persona = await resolvePersona(values, partnerId, deps, log);
	if (persona === null) return 2;

	const report = await runTier2({
		provider: deps.createProvider(apiKey),
		env,
		profile: partner.profile,
		...persona,
		sourceCommit: deps.env.GITHUB_SHA ?? null,
		scenarios,
		samples,
		// id を名指ししたときは、skip を書いたシナリオも回す。
		runSkipped: (values.scenario?.length ?? 0) > 0,
		now: deps.now,
		onProgress: log,
	});

	const outDir = deps.outDir ?? defaultOutDir;
	mkdirSync(outDir, { recursive: true });
	const stamp = report.meta.timestamp.replace(/[:.]/g, "-");
	const file = join(outDir, `tier2-${stamp}.json`);
	writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);

	log(formatSummary(report));
	log(`\nJSON: ${file}`);
	return values.strict && report.violations.length > 0 ? 1 : 0;
};
