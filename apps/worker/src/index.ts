import { ADMIN_API_PREFIX } from "@yunomi/admin-contract";
import { type DomainError, ok, type Result } from "@yunomi/core";
import {
	DISCORD_MESSAGE_CREATED,
	DISCORD_VOICE_EVENTS_PATH,
	DISCORD_VOICE_UTTERANCE,
	discordSentSchema,
	discordVoiceConnectionSchema,
	type GatewayResponse,
	type HeardUtterance,
	type InboundMessage,
	toHeardUtterance,
	toInboundMessage,
	toVoiceStateUpdate,
	type VoiceResponse,
} from "@yunomi/protocol";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import * as v from "valibot";
import { handleAdminApi } from "./admin/api.ts";
import { ADMIN_BASE, serveAdminAsset } from "./admin/static.ts";
import { purgeExpiredAudit } from "./audit-store.ts";
import { authenticate, type Caller, type Principal } from "./auth/access.ts";
import type { CapabilityEnv } from "./capabilities.ts";
import { purgeExpiredConversationMessages } from "./conversation-log.ts";
import { PartnerDO } from "./do/partner-do.ts";
import { accessEnv, partnerNamespace } from "./env.ts";
import { aggregateDailyKpis } from "./kpi-store.ts";
import { purgeExpiredCandidates } from "./memory.ts";
import { vectorDepsFromEnv } from "./memory-index/vectors.ts";
import {
	defaultPartnerProfile,
	partnerProfile,
	partnerProfiles,
} from "./partners.ts";
import { createSnapshot } from "./snapshot.ts";
import { purgeExpiredSnapshots } from "./snapshot-store.ts";
import {
	handleWorkingEvents,
	handleWorkingMemory,
	handleWorkingPersona,
	WORKING_EVENTS_PATH,
	WORKING_MEMORY_PATH,
	WORKING_PERSONA_PATH,
} from "./working.ts";
import { purgeFinishedWorkingEvents } from "./working-events.ts";

export { PartnerDO };

const DISCORD_EVENTS_PATH = "/v1/interfaces/discord/events";
const DISCORD_SENT_PATH = /^\/v1\/partners\/([^/]+)\/discord\/sent$/;
const DISCORD_VOICE_CONNECTION_PATH =
	/^\/v1\/partners\/([^/]+)\/discord\/voice-connection$/;
const VOICE_SOCKET_PATH = /^\/v1\/partners\/([^/]+)\/voice\/socket$/;

// テキストは relay（gateway）、VC は yunomi-voice（voice）が受け持つ。
const GATEWAY_ONLY: readonly Caller[] = ["gateway"];
const VOICE_ONLY: readonly Caller[] = ["voice"];
const DISCORD_EVENT_CALLERS: readonly Caller[] = ["gateway", "voice"];

export default {
	async fetch(request, env, ctx): Promise<Response> {
		const { pathname } = new URL(request.url);
		if (request.method === "GET" && pathname === "/health") {
			return health(env);
		}
		if (pathname.startsWith(`${ADMIN_API_PREFIX}/`)) {
			return handleAdminApi(request, env);
		}
		if (pathname === "/admin" || pathname.startsWith(ADMIN_BASE)) {
			return serveAdminAsset(request);
		}
		if (pathname === DISCORD_EVENTS_PATH) {
			return discordEvents(request, env);
		}
		if (pathname === DISCORD_VOICE_EVENTS_PATH) {
			return discordVoiceEvents(request, env);
		}
		const connectionPartnerId =
			DISCORD_VOICE_CONNECTION_PATH.exec(pathname)?.[1];
		if (connectionPartnerId !== undefined) {
			return discordVoiceConnection(
				request,
				env,
				decodeURIComponent(connectionPartnerId),
			);
		}
		const socketPartnerId = VOICE_SOCKET_PATH.exec(pathname)?.[1];
		if (socketPartnerId !== undefined) {
			return voiceSocket(request, env, decodeURIComponent(socketPartnerId));
		}
		const workingPartnerId = WORKING_MEMORY_PATH.exec(pathname)?.[1];
		if (workingPartnerId !== undefined) {
			return handleWorkingMemory(
				request,
				env,
				decodeURIComponent(workingPartnerId),
				(task) => ctx.waitUntil(task),
			);
		}
		const personaPartnerId = WORKING_PERSONA_PATH.exec(pathname)?.[1];
		if (personaPartnerId !== undefined) {
			return handleWorkingPersona(
				request,
				env,
				decodeURIComponent(personaPartnerId),
				async (id) => {
					const partner = partnerNamespace(env);
					return partner.get(partner.idFromName(id)).workingPersona();
				},
			);
		}
		const eventsPartnerId = WORKING_EVENTS_PATH.exec(pathname)?.[1];
		if (eventsPartnerId !== undefined) {
			return handleWorkingEvents(
				request,
				env,
				decodeURIComponent(eventsPartnerId),
			);
		}
		const sentPartnerId = DISCORD_SENT_PATH.exec(pathname)?.[1];
		if (sentPartnerId !== undefined) {
			return discordSent(request, env, decodeURIComponent(sentPartnerId));
		}
		return Response.json({ error: "not_found" }, { status: 404 });
	},

	async scheduled(controller, env): Promise<void> {
		const db = drizzle(env.DB);
		const now = new Date(controller.scheduledTime);
		// Snapshot の失敗で KPI 集計と audit 削除を止めない。audit が先に消えても Snapshot は影響を受けない。
		for (const p of partnerProfiles)
			await snapshotDaily(env, p.partner_id, now);
		// 集計に失敗したら削除しない。削除済みの行は再集計できない。
		await aggregateDailyKpis(db, now, lifestyleDayBoundaryOf);
		await purgeExpiredAudit(db, now);
		await purgeExpiredCandidates(db, now);
		await purgeFinishedWorkingEvents(db, now);
		// OWNER_DISCORD_USER_ID は production だけが宣言する secret なので Env の型に無い。
		// 持ち主が分からないまま消すと持ち主の発言まで消えるため、無ければ保持期間の削除をしない。
		const ownerId = (env as Env & Pick<CapabilityEnv, "OWNER_DISCORD_USER_ID">)
			.OWNER_DISCORD_USER_ID;
		if (!ownerId) return;
		for (const p of partnerProfiles)
			await purgeExpiredConversationMessages(
				db,
				p.partner_id,
				ownerId,
				now,
				vectorDepsFromEnv(env),
			);
	},
} satisfies ExportedHandler<Env>;

// 名簿にない partner の audit は来ないはずだが、来ても集計からは落とさない。
const lifestyleDayBoundaryOf = (partnerId: string): string =>
	(partnerProfile(partnerId) ?? defaultPartnerProfile).living_rhythm
		.lifestyle_day_boundary;

const snapshotDaily = async (
	env: Env,
	partnerId: string,
	now: Date,
): Promise<void> => {
	try {
		const partner = partnerNamespace(env);
		const created = await createSnapshot({
			db: env.DB,
			partner: partner.get(partner.idFromName(partnerId)),
			partnerId,
			env: env.YUNOMI_ENV,
			now,
			bucket: env.SNAPSHOTS,
			recipient: env.SNAPSHOT_AGE_RECIPIENT,
		});
		if (!created.ok) console.error("snapshot create failed", created.error);
	} catch (e) {
		console.error("snapshot create failed", e);
	}
	try {
		await purgeExpiredSnapshots(env.SNAPSHOTS, partnerId, now);
	} catch (e) {
		console.error("snapshot purge failed", e);
	}
};

const isCallerIn = (p: Principal, allowed: readonly Caller[]) =>
	p.kind === "service" && allowed.includes(p.caller);

const forbidden = () => Response.json({ error: "forbidden" }, { status: 403 });

async function discordEvents(request: Request, env: Env): Promise<Response> {
	const read = await readServiceJson(request, env, DISCORD_EVENT_CALLERS);
	if ("response" in read) return read.response;
	// 同じ口で、発話は yunomi-voice だけから、テキストの発言は relay だけから受ける。
	// 知らない type は発言のスキーマで弾くので、relay だけに絞った側に入れる。
	const allowed =
		envelopeType(read.body) === DISCORD_VOICE_UTTERANCE
			? VOICE_ONLY
			: GATEWAY_ONLY;
	if (!isCallerIn(read.principal, allowed)) return forbidden();
	const event = toDiscordEvent(read.body);
	if (!event.ok) {
		return Response.json(
			{ error: "validation_failed", message: event.error.message },
			{ status: 400 },
		);
	}
	if (!partnerProfile(event.value.value.partnerId)) {
		return Response.json({ error: "unknown_partner" }, { status: 404 });
	}

	const partner = partnerNamespace(env);
	const stub = partner.get(partner.idFromName(event.value.value.partnerId));
	const { audit: _audit, ...response } =
		event.value.type === DISCORD_VOICE_UTTERANCE
			? await stub.handleVoiceUtterance(event.value.value)
			: await stub.handleDiscordMessage(event.value.value);
	return Response.json(response satisfies GatewayResponse);
}

type DiscordEvent =
	| { type: typeof DISCORD_VOICE_UTTERANCE; value: HeardUtterance }
	| { type: typeof DISCORD_MESSAGE_CREATED; value: InboundMessage };

// 中身の検証は type ごとのスキーマに任せ、ここでは Envelope の type で振り分け先だけを決める。
// 知らない type は発言のスキーマで弾かせる。
const envelopeType = (body: unknown): unknown =>
	typeof body === "object" && body !== null && "type" in body
		? body.type
		: undefined;

const toDiscordEvent = (body: unknown): Result<DiscordEvent, DomainError> => {
	const type = envelopeType(body);
	if (type === DISCORD_VOICE_UTTERANCE) {
		const heard = toHeardUtterance(body);
		return heard.ok ? ok({ type, value: heard.value }) : heard;
	}
	const inbound = toInboundMessage(body);
	return inbound.ok
		? ok({ type: DISCORD_MESSAGE_CREATED, value: inbound.value })
		: inbound;
};

// 常駐部分からの POST を受ける経路の共通部分: メソッド・認証・caller・JSON 本文。
async function readServiceJson(
	request: Request,
	env: Env,
	allowed: readonly Caller[],
): Promise<{ body: unknown; principal: Principal } | { response: Response }> {
	if (request.method !== "POST") {
		return {
			response: Response.json({ error: "method_not_allowed" }, { status: 405 }),
		};
	}
	const auth = await authenticate(request, accessEnv(env));
	if (!auth.ok) {
		return {
			response: Response.json(
				{ error: auth.failure.error },
				{ status: auth.failure.status },
			),
		};
	}
	if (!isCallerIn(auth.principal, allowed)) {
		return { response: forbidden() };
	}
	try {
		return { body: await request.json(), principal: auth.principal };
	} catch {
		return {
			response: Response.json({ error: "invalid_json" }, { status: 400 }),
		};
	}
}

async function discordVoiceEvents(
	request: Request,
	env: Env,
): Promise<Response> {
	const read = await readServiceJson(request, env, VOICE_ONLY);
	if ("response" in read) return read.response;
	const update = toVoiceStateUpdate(read.body);
	if (!update.ok) {
		return Response.json(
			{ error: "validation_failed", message: update.error.message },
			{ status: 400 },
		);
	}
	if (!partnerProfile(update.value.partnerId)) {
		return Response.json({ error: "unknown_partner" }, { status: 404 });
	}
	const partner = partnerNamespace(env);
	const stub = partner.get(partner.idFromName(update.value.partnerId));
	const response = await stub.handleVoiceState(update.value);
	return Response.json(response satisfies VoiceResponse);
}

async function discordVoiceConnection(
	request: Request,
	env: Env,
	partnerId: string,
): Promise<Response> {
	const read = await readServiceJson(request, env, VOICE_ONLY);
	if ("response" in read) return read.response;
	if (!partnerProfile(partnerId)) {
		return Response.json({ error: "unknown_partner" }, { status: 404 });
	}
	const parsed = v.safeParse(discordVoiceConnectionSchema, read.body);
	if (!parsed.success) {
		return Response.json(
			{
				error: "validation_failed",
				message: parsed.issues
					.map((i) => v.getDotPath(i) ?? i.message)
					.join(", "),
			},
			{ status: 400 },
		);
	}
	const partner = partnerNamespace(env);
	const stub = partner.get(partner.idFromName(partnerId));
	return Response.json(await stub.reportVoiceConnection(parsed.output));
}

async function discordSent(
	request: Request,
	env: Env,
	partnerId: string,
): Promise<Response> {
	if (request.method !== "POST") {
		return Response.json({ error: "method_not_allowed" }, { status: 405 });
	}
	const auth = await authenticate(request, accessEnv(env));
	if (!auth.ok) {
		return Response.json(
			{ error: auth.failure.error },
			{ status: auth.failure.status },
		);
	}
	if (!isCallerIn(auth.principal, GATEWAY_ONLY)) return forbidden();
	if (!partnerProfile(partnerId)) {
		return Response.json({ error: "unknown_partner" }, { status: 404 });
	}

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "invalid_json" }, { status: 400 });
	}
	const parsed = v.safeParse(discordSentSchema, body);
	if (!parsed.success) {
		return Response.json(
			{
				error: "validation_failed",
				message: parsed.issues
					.map((i) => v.getDotPath(i) ?? i.message)
					.join(", "),
			},
			{ status: 400 },
		);
	}

	const partner = partnerNamespace(env);
	const stub = partner.get(partner.idFromName(partnerId));
	return Response.json(await stub.bindSentMessage(parsed.output));
}

// yunomi-voice が PartnerDO に張る WebSocket。受け入れは DO が Hibernation API で行う。
async function voiceSocket(
	request: Request,
	env: Env,
	partnerId: string,
): Promise<Response> {
	if (request.method !== "GET") {
		return Response.json({ error: "method_not_allowed" }, { status: 405 });
	}
	const auth = await authenticate(request, accessEnv(env));
	if (!auth.ok) {
		return Response.json(
			{ error: auth.failure.error },
			{ status: auth.failure.status },
		);
	}
	if (!isCallerIn(auth.principal, ["voice"])) return forbidden();
	if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
		return Response.json({ error: "upgrade_required" }, { status: 426 });
	}
	if (!partnerProfile(partnerId)) {
		return Response.json({ error: "unknown_partner" }, { status: 404 });
	}
	const partner = partnerNamespace(env);
	return partner.get(partner.idFromName(partnerId)).fetch(request);
}

async function health(env: Env): Promise<Response> {
	// 疎通確認用に固定名の DO を使う。パートナーごとの DO は idFromName(partner_id) で引く。
	const partner = partnerNamespace(env);
	const stub = partner.get(partner.idFromName("health"));
	const doResult = await stub.ping();
	const [d1Row] = await drizzle(env.DB).all<{ one: number }>(
		sql`SELECT 1 AS one`,
	);
	return Response.json({
		ok: true,
		env: env.YUNOMI_ENV,
		do: doResult,
		d1: d1Row?.one ?? null,
	});
}
