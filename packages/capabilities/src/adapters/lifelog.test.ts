import type { DomainError, Result } from "@yunomi/core";
import { describe, expect, it } from "vitest";
import type { CallContext, CapabilityResponse } from "../contract.ts";
import { lifelogRecent } from "../definitions/lifelog.ts";
import { createLifelogAdapter } from "./lifelog.ts";

type Call = { url: URL; init: RequestInit };
type Step = Response | Error;

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

const rpc = (structuredContent: unknown, isError = false) =>
	json({
		jsonrpc: "2.0",
		id: 1,
		result: { content: [], structuredContent, ...(isError ? { isError } : {}) },
	});

// events と morning を並べて呼ぶので、呼ばれた道具の名前で返すものを選ぶ
const setup = (byTool: Record<string, Step>) => {
	const calls: Call[] = [];
	const fetchFn = (async (
		input: string | URL | Request,
		init?: RequestInit,
	) => {
		calls.push({ url: new URL(String(input)), init: init ?? {} });
		const name = (
			JSON.parse(String(init?.body)) as { params: { name: string } }
		).params.name;
		const step = byTool[name];
		if (step === undefined) throw new Error("想定外の fetch");
		if (step instanceof Error) throw step;
		return step.clone();
	}) as typeof fetch;
	const adapter = createLifelogAdapter({
		fetch: fetchFn,
		baseUrl: "https://lifelog.example.test/",
		accessClientId: "id-1",
		accessClientSecret: "secret-1",
	});
	return { adapter, calls };
};

const context: CallContext = {
	partnerId: "partner-1",
	speakerId: "speaker-1",
	isOwner: true,
	channelId: "channel-1",
	sourceMessageId: "1234567890123456789",
	now: new Date("2026-01-10T03:00:00Z"),
};

const read = (
	adapter: ReturnType<typeof setup>["adapter"],
	input: unknown = {},
) =>
	adapter.execute({
		requestId: "req-1",
		tool: lifelogRecent.name,
		input,
		context,
	});

const successOf = (
	r: Result<CapabilityResponse, DomainError>,
): CapabilityResponse => {
	if (!r.ok) throw new Error(`成功のはず: ${r.error.message}`);
	return r.value;
};

const errorOf = (r: Result<CapabilityResponse, DomainError>): DomainError => {
	if (r.ok) throw new Error("失敗のはず");
	return r.error;
};

const events = {
	today: "2026-01-10",
	last_ride: "2026-01-06",
	days_since_ride: 4,
	events: [
		{
			date: "2026-01-09",
			kind: "hrv_low",
			value: 10,
			usual: 20,
			streak: 2,
			text: "HRV 10 ms で低め。ふだんは 20 ms（2 日続けて）",
		},
		{
			date: "2026-01-09",
			kind: "unknown",
			value: 1,
			usual: null,
			streak: 1,
			text: null,
		},
	],
};

const morning = {
	today: "2026-01-10",
	copied_at: null,
	rows: [
		{
			date: "2026-01-10",
			hrv: 30.4,
			hrv_avg28: 40.2,
			resting_hr: 55,
			resting_hr_avg28: 52.6,
			sleep_secs: 18_000,
			sleep_secs_avg28: 25_000,
			sleep_start: "2026-01-09T16:30:00Z",
			sleep_end: "2026-01-09T21:30:00Z",
		},
	],
};

describe("lifelog adapter", () => {
	it("events と morning を MCP の tools/call で読み、話に使える形にまとめる", async () => {
		const { adapter, calls } = setup({
			events: rpc(events),
			morning: rpc(morning),
		});
		const res = successOf(await read(adapter));

		expect(res.data).toEqual({
			last_ride: "2026-01-06",
			days_since_ride: 4,
			events: [
				{
					date: "2026-01-09",
					kind: "hrv_low",
					text: "HRV 10 ms で低め。ふだんは 20 ms（2 日続けて）",
					streak: 2,
				},
			],
			morning: {
				hrv_ms: 30,
				hrv_usual_ms: 40,
				resting_hr_bpm: 55,
				resting_hr_usual_bpm: 53,
				sleep_hours: 5,
				sleep_usual_hours: 6.9,
				sleep_start: new Date("2026-01-09T16:30:00Z"),
				sleep_end: new Date("2026-01-09T21:30:00Z"),
			},
		});
		expect(res.summary).not.toMatch(/HRV|30/);

		expect(calls).toHaveLength(2);
		for (const c of calls) {
			expect(c.url.toString()).toBe("https://lifelog.example.test/mcp");
			const headers = new Headers(c.init.headers);
			expect(headers.get("cf-access-client-id")).toBe("id-1");
			expect(headers.get("cf-access-client-secret")).toBe("secret-1");
		}
		const bodies = calls.map(
			(c) =>
				JSON.parse(String(c.init.body)) as { method: string; params: unknown },
		);
		expect(bodies).toContainEqual(
			expect.objectContaining({
				method: "tools/call",
				params: { name: "events", arguments: { days: 7 } },
			}),
		);
		expect(bodies).toContainEqual(
			expect.objectContaining({
				method: "tools/call",
				params: { name: "morning", arguments: { days: 1 } },
			}),
		);
	});

	it("今朝の行が無ければ morning は null", async () => {
		const { adapter } = setup({
			events: rpc(events),
			morning: rpc({ today: "2026-01-10", rows: [] }),
		});
		expect(successOf(await read(adapter)).data).toMatchObject({
			morning: null,
		});
	});

	it("Access に弾かれたら再試行しない失敗にする", async () => {
		const { adapter } = setup({ events: json({}, 403), morning: rpc(morning) });
		const e = errorOf(await read(adapter));
		expect(e.type).toBe("ExternalServiceUnavailable");
		expect(e.retryable).toBe(false);
	});

	it("5xx と接続の失敗は再試行できる失敗にする", async () => {
		expect(
			errorOf(
				await read(
					setup({ events: json({}, 502), morning: rpc(morning) }).adapter,
				),
			).retryable,
		).toBe(true);
		expect(
			errorOf(
				await read(
					setup({ events: new Error("down"), morning: rpc(morning) }).adapter,
				),
			).retryable,
		).toBe(true);
	});

	it("道具の失敗と、想定と違う中身は失敗にする", async () => {
		expect(
			errorOf(
				await read(
					setup({ events: rpc({}, true), morning: rpc(morning) }).adapter,
				),
			).type,
		).toBe("ExternalServiceUnavailable");
		expect(
			errorOf(
				await read(
					setup({ events: rpc({ today: 1 }), morning: rpc(morning) }).adapter,
				),
			).message,
		).toContain("events");
	});
});
