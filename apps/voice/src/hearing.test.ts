import { err, externalServiceUnavailable, ok } from "@yunomi/core";
import { toHeardUtterance } from "@yunomi/protocol";
import { describe, expect, it, vi } from "vitest";
import type { Utterance } from "./ears.ts";
import { createHearing } from "./hearing.ts";
import type { Transcript } from "./kukicha-client.ts";
import { silentLogger } from "./logger.ts";

const where = { guildId: "1", channelId: "2" };

const utterance = (n: number): Utterance => ({
	userId: "42",
	wav: new Uint8Array([n]),
	startedAt: new Date("2026-01-01T00:00:00.000Z"),
	endedAt: new Date("2026-01-01T00:00:02.200Z"),
	durationMs: 1500,
});

const setup = (
	transcribe: (wav: Uint8Array) => Promise<unknown>,
	response: unknown = ok({
		action: "ack",
		voice: { leave: { guild_id: "1" } },
	}),
	opts: {
		displayName?: string | null;
		connected?: () => string | null;
		now?: () => Date;
	} = {},
) => {
	const kukicha = {
		transcribe: vi.fn(async (r: { wav: Uint8Array; speaker: string }) =>
			transcribe(r.wav),
		),
	};
	const client = {
		sendUtterance: vi.fn(async (_e: unknown) => response),
	};
	const voice = { apply: vi.fn(async (_d: unknown, _t: unknown) => {}) };
	const logger = {
		...silentLogger,
		debug: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
	};
	const hear = createHearing({
		kukicha: kukicha as never,
		client: client as never,
		partnerId: "yukarin",
		ownerUserId: "42",
		displayNameOf: () =>
			opts.displayName === undefined ? "持ち主" : opts.displayName,
		connectedChannelOf: opts.connected ?? (() => "2"),
		voice,
		now: opts.now ?? (() => new Date("2026-01-01T00:00:05.000Z")),
		logger,
	});
	return { client, hear, kukicha, logger, voice };
};

const said = (text: string) =>
	ok<Transcript>({ text, durationMs: 1200 }) as unknown;

describe("createHearing", () => {
	it("STT と Worker の時間を測り、同じ event_id で声の指示に渡す", async () => {
		let t = Date.parse("2026-01-01T00:00:02.500Z");
		const { client, hear, logger, voice } = setup(
			async () => {
				t += 1700;
				return said("もう少し");
			},
			undefined,
			{ now: () => new Date(t) },
		);
		client.sendUtterance.mockImplementationOnce(async () => {
			t += 5300;
			return ok({ action: "ack", voice: { leave: { guild_id: "1" } } });
		});
		await hear(utterance(1), where);
		const eventId = client.sendUtterance.mock.calls[0]?.[0] as {
			event_id: string;
		};
		expect(logger.info).toHaveBeenCalledWith(
			"stt started",
			expect.objectContaining({ event_id: eventId.event_id, queued_ms: 300 }),
		);
		expect(logger.info).toHaveBeenCalledWith(
			"utterance transcribed",
			expect.objectContaining({ event_id: eventId.event_id, stt_ms: 1700 }),
		);
		expect(logger.info).toHaveBeenCalledWith("acked", {
			event_id: eventId.event_id,
			worker_ms: 5300,
		});
		expect(voice.apply).toHaveBeenCalledWith(expect.anything(), {
			eventId: eventId.event_id,
			endedAt: Date.parse("2026-01-01T00:00:02.200Z"),
			queuedMs: 300,
			sttMs: 1700,
			workerMs: 5300,
		});
	});

	it("持ち主の id を speaker にして文字にする", async () => {
		const { hear, kukicha } = setup(async () => said(""));
		await hear(utterance(1), where);
		expect(kukicha.transcribe).toHaveBeenCalledWith({
			wav: new Uint8Array([1]),
			speaker: "42",
		});
	});

	it("空の text は Worker に送らない", async () => {
		const { client, hear } = setup(async () => said("  "));
		await hear(utterance(1), where);
		expect(client.sendUtterance).not.toHaveBeenCalled();
	});

	it("空でない text は discord.voice.utterance として送り、応答の voice を実行する", async () => {
		const { client, hear, logger, voice } = setup(async () =>
			said("こんにちは"),
		);
		await hear(utterance(1), where);
		const sent = client.sendUtterance.mock.calls[0]?.[0];
		const heard = toHeardUtterance(sent);
		expect(heard.ok && heard.value).toMatchObject({
			partnerId: "yukarin",
			guildId: "1",
			channelId: "2",
			author: { id: "42", displayName: "持ち主" },
			text: "こんにちは",
			durationMs: 1200,
			occurredAt: new Date("2026-01-01T00:00:00.000Z"),
		});
		expect(voice.apply).toHaveBeenCalledWith(
			{ leave: { guild_id: "1" } },
			expect.objectContaining({
				eventId: (sent as { event_id: string }).event_id,
			}),
		);
		// info 以上のログに文字を出さない
		expect(JSON.stringify(logger.info.mock.calls)).not.toContain("こんにちは");
	});

	it("reply はテキストを送らず voice だけ実行し、警告を残す", async () => {
		const { hear, logger, voice } = setup(
			async () => said("こんにちは"),
			ok({
				action: "reply",
				content: "やあ",
				voice: { leave: { guild_id: "1" } },
			}),
		);
		await hear(utterance(1), where);
		expect(voice.apply).toHaveBeenCalledWith(
			{ leave: { guild_id: "1" } },
			expect.anything(),
		);
		expect(logger.warn).toHaveBeenCalledWith(
			"reply not sent by voice",
			expect.objectContaining({ event_id: expect.any(String) }),
		);
	});

	it("kukicha の失敗は捨てて次の発話に進む", async () => {
		const { client, hear, logger } = setup(async (wav) =>
			wav[0] === 1
				? err(externalServiceUnavailable({ service: "kukicha" }))
				: said("つぎ"),
		);
		await Promise.all([hear(utterance(1), where), hear(utterance(2), where)]);
		expect(logger.warn).toHaveBeenCalledWith(
			"utterance dropped",
			expect.objectContaining({ error: "ExternalServiceUnavailable" }),
		);
		expect(client.sendUtterance).toHaveBeenCalledTimes(1);
	});

	it("同じ VC の発話は、前の発話の送信が終わってから次を文字にする", async () => {
		const order: string[] = [];
		let release = () => {};
		const { client, hear } = setup(async (wav) => {
			order.push(`stt:${wav[0]}`);
			return said(`発話${wav[0]}`);
		});
		client.sendUtterance.mockImplementationOnce(async () => {
			order.push("send:1");
			await new Promise<void>((r) => {
				release = r;
			});
			return ok({ action: "ignore" });
		});
		const first = hear(utterance(1), where);
		const second = hear(utterance(2), where);
		await vi.waitFor(() => expect(order).toContain("send:1"));
		expect(order).toEqual(["stt:1", "send:1"]);
		release();
		await Promise.all([first, second]);
		expect(order).toEqual(["stt:1", "send:1", "stt:2"]);
	});

	it("Worker への送信が失敗したら捨てて次の発話に進む", async () => {
		const { client, hear, logger } = setup(async (wav) =>
			said(`発話${wav[0]}`),
		);
		client.sendUtterance.mockResolvedValueOnce(
			err(externalServiceUnavailable({ service: "yunomi" })),
		);
		await Promise.all([hear(utterance(1), where), hear(utterance(2), where)]);
		expect(logger.error).toHaveBeenCalledWith(
			"yunomi request failed",
			expect.objectContaining({ error: "ExternalServiceUnavailable" }),
		);
		expect(client.sendUtterance).toHaveBeenCalledTimes(2);
	});

	it("voice の失敗はログに残す", async () => {
		const { hear, logger, voice } = setup(async () => said("こんにちは"));
		voice.apply.mockRejectedValueOnce(new Error("boom"));
		await hear(utterance(1), where);
		expect(voice.apply).toHaveBeenCalledWith(
			{ leave: { guild_id: "1" } },
			expect.anything(),
		);
		await vi.waitFor(() =>
			expect(logger.error).toHaveBeenCalledWith(
				"voice directive failed",
				expect.objectContaining({ error: "Error" }),
			),
		);
	});

	it("ignore は VC を操作しない", async () => {
		const { hear, voice } = setup(
			async () => said("こんにちは"),
			ok({ action: "ignore" }),
		);
		await hear(utterance(1), where);
		expect(voice.apply).not.toHaveBeenCalled();
	});

	it("表示名が取れなければ user id を表示名にする", async () => {
		const { client, hear } = setup(async () => said("こんにちは"), undefined, {
			displayName: null,
		});
		await hear(utterance(1), where);
		const heard = toHeardUtterance(client.sendUtterance.mock.calls[0]?.[0]);
		expect(heard.ok && heard.value.author).toEqual({
			id: "42",
			displayName: "42",
		});
	});

	it("話し始めから 60 秒を過ぎた発話は文字にせず捨てる", async () => {
		const { client, hear, kukicha } = setup(
			async () => said("こんにちは"),
			undefined,
			{ now: () => new Date("2026-01-01T00:01:00.001Z") },
		);
		await hear(utterance(1), where);
		expect(kukicha.transcribe).not.toHaveBeenCalled();
		expect(client.sendUtterance).not.toHaveBeenCalled();
	});

	it("文字にしている間に 60 秒を過ぎたら Worker に送らない", async () => {
		let clock = new Date("2026-01-01T00:00:05.000Z");
		const { client, hear, kukicha } = setup(
			async () => {
				clock = new Date("2026-01-01T00:01:00.001Z");
				return said("こんにちは");
			},
			undefined,
			{ now: () => clock },
		);
		await hear(utterance(1), where);
		expect(kukicha.transcribe).toHaveBeenCalledTimes(1);
		expect(client.sendUtterance).not.toHaveBeenCalled();
	});

	it("VC を出た・移ったあとは、残った発話をその VC に送らない", async () => {
		let connected: string | null = "2";
		const { client, hear, kukicha } = setup(
			async () => {
				connected = "3";
				return said("こんにちは");
			},
			undefined,
			{ connected: () => connected },
		);
		await hear(utterance(1), where);
		expect(kukicha.transcribe).toHaveBeenCalledTimes(1);
		expect(client.sendUtterance).not.toHaveBeenCalled();

		connected = null;
		await hear(utterance(2), where);
		expect(kukicha.transcribe).toHaveBeenCalledTimes(1);
	});
});
