import {
	type DomainError,
	err,
	externalServiceUnavailable,
	ok,
	type Result,
	rateLimited,
	validationFailed,
} from "@yunomi/core";
import * as v from "valibot";
import type { CapabilityAdapter, CapabilityResponse } from "../contract.ts";
import { lifelogRecent } from "../definitions/lifelog.ts";
import { parseToolInput } from "../input.ts";

const SERVICE = "lifelog";
const MCP_PROTOCOL_VERSION = "2025-06-18";
// lifelog は D1 を読むだけなので速い。道具のループ全体（45 秒）を食わないよう短く切る。
const DEFAULT_TIMEOUT_MS = 10_000;
const EVENT_DAYS = 7;

export type LifelogDeps = {
	fetch: typeof fetch;
	/** lifelog の origin（例 `https://lifelog.chanu.co`）。 */
	baseUrl: string;
	/** Cloudflare Access のサービストークン。 */
	accessClientId: string;
	accessClientSecret: string;
	timeoutMs?: number;
};

const num = v.nullish(v.number());

const EventsContent = v.object({
	today: v.string(),
	last_ride: v.nullish(v.string()),
	days_since_ride: v.nullish(v.number()),
	events: v.array(
		v.object({
			date: v.string(),
			kind: v.string(),
			streak: v.number(),
			text: v.nullable(v.string()),
		}),
	),
});

const MorningContent = v.object({
	today: v.string(),
	rows: v.array(
		v.object({
			date: v.string(),
			hrv: num,
			hrv_avg28: num,
			resting_hr: num,
			resting_hr_avg28: num,
			sleep_secs: num,
			sleep_secs_avg28: num,
			sleep_start: v.nullish(v.string()),
			sleep_end: v.nullish(v.string()),
		}),
	),
});

const RpcResponse = v.object({
	result: v.optional(
		v.object({
			structuredContent: v.optional(v.unknown()),
			isError: v.optional(v.boolean()),
		}),
	),
	error: v.optional(v.object({ message: v.optional(v.string()) })),
});

// externalServiceUnavailable は retryable: true で作られる。直らない失敗は retryable を下げる。
const unavailable = (detail: string, retryable = true): DomainError => {
	const base = externalServiceUnavailable({ service: SERVICE });
	return { ...base, retryable, message: `${base.message}: ${detail}` };
};

const round = (value: number | null | undefined, digits = 0): number | null =>
	value == null ? null : Number(value.toFixed(digits));

const hours = (secs: number | null | undefined): number | null =>
	secs == null ? null : round(secs / 3600, 1);

const date = (iso: string | null | undefined): Date | null => {
	if (iso == null) return null;
	const d = new Date(iso);
	return Number.isNaN(d.getTime()) ? null : d;
};

/**
 * lifelog（chabashira の Worker）の MCP（`POST /mcp`）の adapter。状態を持たない tools/call を 2 回呼び、読むだけ。
 * summary には件数だけを書き、体の値は入れない。
 */
export const createLifelogAdapter = (deps: LifelogDeps): CapabilityAdapter => {
	// Workers の fetch は this が globalThis でないと Illegal invocation になるため、プロパティ越しに呼ばない。
	const doFetch = deps.fetch;
	const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const endpoint = `${deps.baseUrl.replace(/\/+$/, "")}/mcp`;

	const httpFailure = (res: Response): DomainError => {
		if (res.status === 429) return rateLimited({ retryAfterMs: null });
		// Access が弾いたときは lifelog に届いていない。サービストークンの失効や設定の誤りで、再試行しても直らない。
		if (
			res.status === 401 ||
			res.status === 403 ||
			(res.status >= 300 && res.status < 400)
		) {
			return unavailable(
				`lifelog の認証に失敗した (${res.status})。Access のサービストークンを確認する`,
				false,
			);
		}
		return unavailable(`lifelog が ${res.status} を返した`, res.status >= 500);
	};

	const call = async <T>(
		name: string,
		args: Record<string, unknown>,
		schema: v.GenericSchema<unknown, T>,
		signal: AbortSignal,
	): Promise<Result<T, DomainError>> => {
		let res: Response;
		try {
			res = await doFetch(endpoint, {
				method: "POST",
				headers: {
					"CF-Access-Client-Id": deps.accessClientId,
					"CF-Access-Client-Secret": deps.accessClientSecret,
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
					"MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name, arguments: args },
				}),
				redirect: "manual",
				signal,
			});
		} catch (e) {
			const timedOut = e instanceof Error && e.name === "TimeoutError";
			return err(
				unavailable(
					timedOut
						? "lifelog の応答がタイムアウトした"
						: "lifelog に接続できない",
				),
			);
		}
		if (!res.ok) return err(httpFailure(res));
		const rpc = v.safeParse(RpcResponse, await res.json().catch(() => null));
		if (!rpc.success) return err(unavailable("lifelog の応答が想定と違う"));
		if (rpc.output.error || rpc.output.result?.isError) {
			return err(unavailable(`lifelog の ${name} が失敗した`, false));
		}
		const content = v.safeParse(schema, rpc.output.result?.structuredContent);
		if (!content.success) {
			const issue = content.issues[0];
			const path = issue === undefined ? null : v.getDotPath(issue);
			return err(
				unavailable(
					`lifelog の ${name} の中身が想定と違う (${path ?? "全体"})`,
				),
			);
		}
		return ok(content.output);
	};

	const read = async (): Promise<Result<CapabilityResponse, DomainError>> => {
		const signal = AbortSignal.timeout(timeoutMs);
		const [events, morning] = await Promise.all([
			call("events", { days: EVENT_DAYS }, EventsContent, signal),
			call("morning", { days: 1 }, MorningContent, signal),
		]);
		if (!events.ok) return events;
		if (!morning.ok) return morning;
		const today = morning.value.rows.find(
			(r) => r.date === morning.value.today,
		);
		return ok({
			data: {
				last_ride: events.value.last_ride ?? null,
				days_since_ride: events.value.days_since_ride ?? null,
				events: events.value.events
					.filter((e) => e.text !== null)
					.map((e) => ({
						date: e.date,
						kind: e.kind,
						text: e.text,
						streak: e.streak,
					})),
				morning:
					today === undefined
						? null
						: {
								hrv_ms: round(today.hrv),
								hrv_usual_ms: round(today.hrv_avg28),
								resting_hr_bpm: round(today.resting_hr),
								resting_hr_usual_bpm: round(today.resting_hr_avg28),
								sleep_hours: hours(today.sleep_secs),
								sleep_usual_hours: hours(today.sleep_secs_avg28),
								sleep_start: date(today.sleep_start),
								sleep_end: date(today.sleep_end),
							},
			},
			summary: `できごと ${events.value.events.length} 件、今朝の記録 ${today === undefined ? "なし" : "あり"}`,
		});
	};

	return {
		tools: [lifelogRecent],
		async execute(request) {
			if (request.tool !== lifelogRecent.name) {
				return err(
					validationFailed({ issues: [`未知の道具: ${request.tool}`] }),
				);
			}
			const input = parseToolInput(lifelogRecent, request.input);
			return input.ok ? read() : input;
		},
	};
};
