import {
	expireDue,
	type PendingOperation,
	type ToolCallRecord,
} from "@yunomi/capabilities";
import {
	buildGatePrompt,
	EXAMPLE_COUNT,
	GATE_RECENT_LIMIT,
	type GateDecision,
	gateOutput,
	PromptBuilder,
	replyMessages,
	selectExamples,
	selectOpening,
	type TurnResponse,
	toBodyIntent,
	toPromptMessage,
	turnOutput,
} from "@yunomi/conversation";
import {
	applyLlmFailure,
	applyLlmSuccess,
	applyRelationshipDelta,
	applyStateDelta,
	applyTimeDecay,
	type BodyState,
	DEFAULT_PARTNER_ID,
	type DomainError,
	externalServiceUnavailable,
	initialPartnerState,
	initialRelationship,
	type LlmHealthUpdate,
	lifestyleDay,
	newId,
	type PartnerProfile,
	type PartnerState,
	type PersonaContent,
	type Result,
	resolveInterests,
	resolveOpinions,
} from "@yunomi/core";
import { HAIKU, type ModelRouter, type RoutedResult } from "@yunomi/llm";
import { type InboundMessage, toReplyResponse } from "@yunomi/protocol";
import type { TurnAuditData } from "../audit.ts";
import type { InterestOpinionRepo } from "../interest-opinion.ts";
import type { MemoryRepo, PromptFact } from "../memory.ts";
import type { RecalledMemory, Recaller } from "../memory-index/index.ts";
import type { OpenLoopRepo } from "../open-loops.ts";
import type { WatchRepo } from "../watches.ts";
import type { WorkNoteRepo } from "../work-notes.ts";
import type { WorkingEventRepo } from "../working-events.ts";
import type { EntityResolver } from "./entities.ts";
import type { HistoryWriter } from "./history.ts";
import { ignoreOutcome, inboundSummary, type TurnOutcome } from "./pipeline.ts";
import type { DoStore } from "./store.ts";
import { runToolLoop, type TurnCapabilities } from "./tool-loop.ts";

export const CONTINUATION_WINDOW_MS = 3 * 60 * 1000;
/** 枠の外から割り込んで返事したあと、同じチャンネルで次に割り込まない間隔。 */
export const INTERJECTION_COOLDOWN_MS = 30 * 60 * 1000;
const MAX_OUTPUT_TOKENS = 3000;
const GATE_MAX_OUTPUT_TOKENS = 300;
// チャンネルの処理は直列なので、遅い判定でほかの発言を待たせない。
export const GATE_TIMEOUT_MS = 8000;
/** 連想を待つ上限。過ぎたら連想なしで返事を作る。 */
export const RECALL_TIMEOUT_MS = 3000;
/** 手がかりにする直近の発言の数（受信した発言を含む）。 */
export const RECALL_CUE_MESSAGES = 3;

/** 同じ Discord にいる、自分以外のパートナー。 */
export type OtherPartner = {
	userId: string;
	displayName: string;
	aliases: readonly string[];
};

export type TurnDeps = {
	store: DoStore;
	profile: PartnerProfile;
	/** 人格の本文と会話例。未指定なら profile から描画した同梱の版を使う。 */
	persona?: PersonaContent;
	partnerUserId: string;
	/** bot の user id が分かっている、自分以外のパートナー。空ならひとりでいるときと同じに振る舞う。 */
	otherPartners?: readonly OtherPartner[];
	now: () => Date;
	createRouter: () => ModelRouter;
	entities: EntityResolver;
	history: HistoryWriter;
	memory: MemoryRepo;
	openLoops: OpenLoopRepo;
	/** オーナーの目標。オーナーが話し相手のターンだけ読む。 */
	goals?: Pick<WorkNoteRepo, "openGoals">;
	/** オーナーの見張り。オーナーが話し相手のターンだけ読む。 */
	watches?: Pick<WatchRepo, "active">;
	/** Working の席の出来事。オーナーが話し相手のターンだけ読む。 */
	workingEvents?: Pick<WorkingEventRepo, "current">;
	interestOpinion: InterestOpinionRepo;
	/** 発声の身体の状態。声が無効な環境では unavailable。 */
	bodyState: () => Promise<BodyState>;
	/** 応答経路から外す書き込み（D1 履歴）を登録する。 */
	background: (task: Promise<void>) => void;
	/** 返事に進むと決まった時点（入口を通った、または割り込みで Haiku が入ると判定した直後）で一度呼ぶ。 */
	onEngaged?: () => void;
	/** 設定されているときだけ、ターンが LLM の tool use のループを回す。 */
	capabilities?: TurnCapabilities;
	/** 連想。未指定なら連想なしで返事を作る。 */
	recall?: Recaller;
	/** 持ち主の Discord user id。会話の塊を連想に使うのは、持ち主が話し相手のターンだけ。 */
	ownerUserId?: string;
};

type RecallOutcome = {
	memories: RecalledMemory[];
	audit: NonNullable<TurnAuditData["recall"]>;
};

/**
 * 返事をするターンの連想。失敗しても時間がかかりすぎても、ターンは落とさず連想なしで続ける。
 * 差し込む記憶の想起の記録は応答を待たせない。
 */
const recallFor = async (
	deps: TurnDeps,
	msg: InboundMessage,
	q: {
		entityId: string;
		facts: readonly PromptFact[];
		recent: readonly { content: string; occurredAt: string; isBot: boolean }[];
		now: Date;
	},
): Promise<RecallOutcome | null> => {
	const recaller = deps.recall;
	if (!recaller) return null;
	const cue = [
		...q.recent
			.filter((m) => !m.isBot)
			.slice(-(RECALL_CUE_MESSAGES - 1))
			.map((m) => withPartnerNames(deps, m.content)),
		withPartnerNames(deps, msg.content),
	];
	const oldest = q.recent[0];
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), RECALL_TIMEOUT_MS);
	});
	try {
		const r = await Promise.race([
			recaller.recall({
				partnerId: deps.profile.partner_id,
				entityId: q.entityId,
				includeConversation:
					deps.ownerUserId !== undefined && msg.author.id === deps.ownerUserId,
				cue,
				now: q.now,
				exclude: q.facts.map((f) => f.source),
				...(oldest ? { conversationBefore: new Date(oldest.occurredAt) } : {}),
			}),
			timeout,
		]);
		if (r === "timeout") {
			return { memories: [], audit: { keys: [], error: "timeout" } };
		}
		if (!r.ok) {
			return { memories: [], audit: { keys: [], error: r.error.type } };
		}
		const memories = r.value.memories;
		if (memories.length > 0) {
			deps.background(
				recaller
					.markRecalled(
						memories.map((m) => m.key),
						q.now,
					)
					.then((marked) => {
						if (!marked.ok) console.error("recall mark failed", marked.error);
					}),
			);
		}
		return {
			memories,
			audit: {
				keys: memories.map((m) => `${m.key.kind}:${m.key.sourceId}`),
				error: null,
			},
		};
	} catch {
		return { memories: [], audit: { keys: [], error: "unexpected" } };
	} finally {
		clearTimeout(timer);
	}
};

const isContinuation = (deps: TurnDeps, msg: InboundMessage): boolean => {
	const last = deps.store.lastPartnerReplyAt(msg.channelId);
	if (last && deps.now().getTime() - last.getTime() <= CONTINUATION_WINDOW_MS) {
		return true;
	}
	return isReplyToSelf(deps, msg);
};

const includesAlias = (text: string, aliases: readonly string[]): boolean => {
	const lower = text.toLowerCase();
	return aliases.some((a) => lower.includes(a.toLowerCase()));
};

const isCalledByName = (deps: TurnDeps, msg: InboundMessage): boolean =>
	includesAlias(msg.content, deps.profile.aliases);

const isReplyToSelf = (deps: TurnDeps, msg: InboundMessage): boolean =>
	msg.replyToMessageId !== null &&
	deps.store.getMessage(msg.replyToMessageId)?.isPartner === true;

const otherPartnerOf = (
	deps: TurnDeps,
	authorId: string,
): OtherPartner | undefined =>
	deps.otherPartners?.find((p) => p.userId === authorId);

// もうひとりのパートナーの bot へのメンション、その発言へのリプライ、その呼び名。
const isAddressedToOtherPartner = (
	deps: TurnDeps,
	msg: InboundMessage,
): boolean => {
	const others = deps.otherPartners ?? [];
	if (others.length === 0) return false;
	const repliedAuthor =
		msg.replyToMessageId === null
			? null
			: (deps.store.getMessage(msg.replyToMessageId)?.authorId ?? null);
	return others.some(
		(p) =>
			msg.mentionedUserIds.includes(p.userId) ||
			repliedAuthor === p.userId ||
			includesAlias(msg.content, p.aliases),
	);
};

/**
 * 宛先のない発言を受け持つのは、このチャンネルで最後に話したパートナー。直近ログに誰もいなければ既定のパートナー。
 * どちらの DO も同じ直近ログから同じ答えを出すので、ふたりが同時に返事をしない。
 */
const holdsFloor = (deps: TurnDeps, msg: InboundMessage): boolean => {
	if ((deps.otherPartners ?? []).length === 0) return true;
	const recent = deps.store.recentMessages(msg.channelId, msg.messageId);
	for (let i = recent.length - 1; i >= 0; i--) {
		const m = recent[i];
		if (!m) continue;
		if (m.isPartner) return true;
		if (otherPartnerOf(deps, m.authorId)) return false;
	}
	return deps.profile.partner_id === DEFAULT_PARTNER_ID;
};

// Discord の本文のメンションは <@id> なので、もうひとりのパートナー宛てだと読めるよう名前に置き換える。
const withPartnerNames = (deps: TurnDeps, text: string): string =>
	(deps.otherPartners ?? []).reduce(
		(t, p) =>
			t.replace(new RegExp(`<@!?${p.userId}>`, "g"), `@${p.displayName}`),
		text,
	);

/** チャンネルログに発言か宛先として出てくる、もうひとりのパートナーの名前。 */
const otherPartnersInLog = (
	deps: TurnDeps,
	recent: readonly { authorId: string; content: string }[],
	msg: InboundMessage,
): string[] =>
	(deps.otherPartners ?? [])
		.filter(
			(p) =>
				msg.mentionedUserIds.includes(p.userId) ||
				recent.some(
					(m) =>
						m.authorId === p.userId ||
						new RegExp(`<@!?${p.userId}>`).test(m.content),
				),
		)
		.map((p) => p.displayName);

// 自分以外へのメンション、または自分の発言ではない発言へのリプライ。
const isAddressedToOther = (deps: TurnDeps, msg: InboundMessage): boolean => {
	if (msg.mentionedUserIds.some((id) => id !== deps.partnerUserId)) return true;
	return (
		msg.replyToMessageId !== null &&
		deps.store.getMessage(msg.replyToMessageId)?.isPartner !== true
	);
};

const loadInterestOpinion = (deps: TurnDeps) =>
	deps.interestOpinion.current(deps.profile).catch(() => ({
		interests: resolveInterests(deps.profile, []),
		opinions: resolveOpinions(deps.profile, []),
	}));

type GateVerdict = { join: true } | { join: false; outcome: TurnOutcome };

/** ゲートに見せる直近ログと、ゆかりと bot を除いた場の人数。 */
const channelCrowd = (deps: TurnDeps, msg: InboundMessage) => {
	const recent = deps.store
		.recentMessages(msg.channelId, msg.messageId)
		.slice(-GATE_RECENT_LIMIT);
	const humans = new Set(
		// 通知を流す bot を人と数えると、2 人きりの場を人どうしの会話と取り違える。
		recent.filter((m) => !m.isPartner && !m.isBot).map((m) => m.authorId),
	);
	humans.add(msg.author.id);
	return { recent, headcount: humans.size };
};

// 宛先のない発言に自分から入るかを Haiku に決めさせる。失敗は llm_health に数えず、黙る。
const judgeInterjection = async (
	deps: TurnDeps,
	msg: InboundMessage,
	interests: Awaited<ReturnType<typeof loadInterestOpinion>>["interests"],
): Promise<GateVerdict> => {
	const now = deps.now();
	const minutesSince = (d: Date) =>
		Math.max(0, Math.floor((now.getTime() - d.getTime()) / 60_000));
	const last = deps.store.lastPartnerReplyAt(msg.channelId);
	const { recent, headcount } = channelCrowd(deps, msg);
	// 状態の seed は書き込みを伴うので、ゲートでは読むだけにして初期値で代える。
	const state = deps.store.getState() ?? initialPartnerState(deps.profile, now);
	// 関係の取得に失敗してもゲートは続ける（初めての相手として扱う）。
	const entityId = await deps.entities
		.find("discord", msg.author.id)
		.catch(() => null);
	const rel = entityId
		? deps.store.getRelationship(deps.profile.partner_id, entityId)
		: null;
	const prompt = buildGatePrompt({
		profile: deps.profile,
		interests: [...interests]
			.sort((a, b) => b.score - a.score)
			.map((i) => ({
				topic: i.topic,
				label: i.label,
				score: i.score,
				summary: i.summary,
			})),
		recent: recent.map((m) => ({
			speaker: m.authorName,
			text: withPartnerNames(deps, m.content),
			minutesAgo: minutesSince(new Date(m.occurredAt)),
			isPartner: m.isPartner,
			isBot: m.isBot,
			...(otherPartnerOf(deps, m.authorId) ? { isOtherPartner: true } : {}),
		})),
		minutesSincePartnerSpoke: last ? minutesSince(last) : null,
		message: {
			speaker: msg.author.displayName,
			text: withPartnerNames(deps, msg.content),
		},
		headcount,
		state,
		relationship: rel
			? {
					familiarity: rel.relationship.familiarity,
					trust: rel.relationship.trust,
				}
			: null,
	});

	const started = Date.now();
	let decision: GateDecision;
	let routed: RoutedResult<GateDecision>;
	try {
		const result = await deps.createRouter().generate({
			system: prompt.system,
			messages: prompt.messages,
			output: gateOutput,
			model: HAIKU,
			maxTokens: GATE_MAX_OUTPUT_TOKENS,
			timeoutMs: GATE_TIMEOUT_MS,
		});
		if (!result.ok) {
			return {
				join: false,
				outcome: ignoreOutcome(msg, "gate_failed", {
					errorType: result.error.type,
					latencyMs: Date.now() - started,
				}),
			};
		}
		routed = result.value;
		decision = routed.output;
	} catch {
		return {
			join: false,
			outcome: ignoreOutcome(msg, "gate_failed", {
				errorType: "unexpected",
				latencyMs: Date.now() - started,
			}),
		};
	}
	if (decision.join) return { join: true };
	return {
		join: false,
		outcome: ignoreOutcome(msg, "gate_rejected", {
			decisionSummary: decision.reason,
			model: routed.model,
			usage: routed.usage,
			latencyMs: routed.latencyMs,
		}),
	};
};

export const runTurn = async (
	deps: TurnDeps,
	msg: InboundMessage,
): Promise<TurnOutcome> => {
	if (msg.author.id === deps.partnerUserId) return ignoreOutcome(msg, "self");
	if (msg.author.isBot) return ignoreOutcome(msg, "bot");

	const { profile, store } = deps;
	const mentioned = msg.mentionedUserIds.includes(deps.partnerUserId);
	// 枠の外から、宛先なしの発言に自分から入るターン。
	let interjection = false;
	let gateInterests:
		| Awaited<ReturnType<typeof loadInterestOpinion>>
		| undefined;
	// もうひとりのパートナーに宛てた発言と、その相手が受け持っている流れには、継続枠の中でも返さない。
	if (
		msg.modality === "text" &&
		!mentioned &&
		!isCalledByName(deps, msg) &&
		!isReplyToSelf(deps, msg)
	) {
		if (isAddressedToOtherPartner(deps, msg)) {
			return ignoreOutcome(msg, "addressed_to_other");
		}
		if (!holdsFloor(deps, msg)) {
			return ignoreOutcome(msg, "other_partner_floor");
		}
	}
	// 聞いた発話は、耳を開けて同じ VC にいる自分に向けた声として扱う。相づちや独り言はターンの中で黙る。
	if (
		msg.modality === "text" &&
		!mentioned &&
		!isContinuation(deps, msg) &&
		!isCalledByName(deps, msg)
	) {
		if (isAddressedToOther(deps, msg)) {
			return ignoreOutcome(msg, "addressed_to_other");
		}
		const lastInterjection = store.lastInterjectionAt(msg.channelId);
		// クールダウンは人どうしの会話に割り込みすぎないためのもので、2 人きりの場では話しかけを無視するだけになる。
		if (
			lastInterjection &&
			channelCrowd(deps, msg).headcount > 1 &&
			deps.now().getTime() - lastInterjection.getTime() <=
				INTERJECTION_COOLDOWN_MS
		) {
			return ignoreOutcome(msg, "interjection_cooldown");
		}
		gateInterests = await loadInterestOpinion(deps);
		const verdict = await judgeInterjection(deps, msg, gateInterests.interests);
		if (!verdict.join) return verdict.outcome;
		interjection = true;
	}
	deps.onEngaged?.();

	const partnerId = profile.partner_id;
	let entityId: string;
	try {
		entityId = await deps.entities.resolve(
			"discord",
			msg.author.id,
			msg.author.displayName,
		);
	} catch {
		return degraded(
			msg,
			externalServiceUnavailable({ service: "d1:entities" }),
			0,
		);
	}

	const seededAt = deps.now();
	const state0 = loadDecayedState(deps, msg, seededAt);
	const rel0 =
		store.getRelationship(partnerId, entityId) ??
		seedRelationship(deps, entityId, seededAt);

	// 記憶の取得に失敗しても会話は続ける（記憶なしで応答する）。
	const facts = await deps.memory
		.topFacts(partnerId, entityId, seededAt)
		.catch(() => []);
	const openLoops = await deps.openLoops
		.topOpen(partnerId, entityId)
		.catch(() => []);

	// 取得に失敗してもプロファイルの初期値で応答する。
	const current = gateInterests ?? (await loadInterestOpinion(deps));

	// 取れなくても会話は続ける（声は使えないものとして扱う）。
	const bodyState = await deps
		.bodyState()
		.catch((): BodyState => "unavailable");

	const speakerIsOwner = deps.capabilities?.isOwner(msg.author.id) ?? false;
	const goals =
		speakerIsOwner && deps.goals
			? await deps.goals.openGoals(partnerId, entityId).catch(() => null)
			: null;
	const watches =
		speakerIsOwner && deps.watches
			? await deps.watches
					.active(partnerId, entityId, seededAt)
					.catch(() => null)
			: null;
	const workingEvents =
		speakerIsOwner && deps.workingEvents
			? await deps.workingEvents.current(partnerId, seededAt).catch(() => null)
			: null;
	const tools = deps.capabilities
		? {
				speakerIsOwner,
				pending: await pendingLines(
					deps.capabilities,
					partnerId,
					msg,
					seededAt,
				),
			}
		: undefined;

	const connection = store.getVoiceConnection();
	const recent = store.recentMessages(msg.channelId, msg.messageId);
	const recalled = await recallFor(deps, msg, {
		entityId,
		facts,
		recent,
		now: seededAt,
	});
	const othersInLog = otherPartnersInLog(deps, recent, msg);
	const prompt = new PromptBuilder().build({
		profile,
		...(deps.persona ? { persona: deps.persona.text } : {}),
		examples: selectExamples(deps.persona?.examples ?? profile.examples, {
			seed: msg.messageId,
			count: EXAMPLE_COUNT,
			familiarity: rel0.relationship.familiarity,
		}),
		opening: selectOpening(msg.messageId),
		bodyState,
		state: state0,
		relationship: {
			speakerName: msg.author.displayName,
			familiarity: rel0.relationship.familiarity,
			trust: rel0.relationship.trust,
		},
		memory: facts.map((f) => ({
			subject: msg.author.displayName,
			predicate: f.predicate,
			object: f.object,
			kind: f.kind,
			observedAt: f.observedAt,
			vague: f.vague,
		})),
		...(recalled?.memories.length
			? {
					recalled: recalled.memories.map((r) => ({
						text: r.text,
						at: r.at,
						vague: r.vague,
					})),
				}
			: {}),
		interests: [...current.interests]
			.sort((a, b) => b.score - a.score)
			.map((i) => ({
				topic: i.topic,
				label: i.label,
				score: i.score,
				summary: i.summary,
			})),
		opinions: current.opinions.map((o) => ({
			topic: o.topic,
			label: o.label,
			stance: o.stance,
			confidence: o.confidence,
		})),
		openLoops,
		...(goals === null ? {} : { goals }),
		...(watches === null ? {} : { watches }),
		...(workingEvents === null ? {} : { workingEvents }),
		now: seededAt,
		tools,
		channel: { name: null, presence: null },
		voice: {
			connectedChannelId: connection?.channelId ?? null,
			listening: connection?.listening ?? false,
			messageChannelId: msg.channelId,
		},
		recent: recent.map((m) => ({
			speaker: m.authorName,
			text: withPartnerNames(deps, m.content),
			modality: m.modality,
			...(otherPartnerOf(deps, m.authorId) ? { otherPartner: true } : {}),
		})),
		...(othersInLog.length > 0 ? { otherPartners: othersInLog } : {}),
		message: {
			...toPromptMessage(msg, deps.partnerUserId),
			text: withPartnerNames(deps, msg.content),
		},
	});

	const started = Date.now();
	let result: Result<RoutedResult<TurnResponse>, DomainError>;
	let toolCalls: ToolCallRecord[] = [];
	try {
		if (deps.capabilities) {
			const looped = await runToolLoop({
				router: deps.createRouter(),
				capabilities: deps.capabilities,
				now: deps.now,
				system: prompt.system,
				messages: prompt.messages,
				maxTokens: MAX_OUTPUT_TOKENS,
				partnerId,
				speaker: { id: msg.author.id, isOwner: speakerIsOwner },
				guildId: msg.guildId,
				channelId: msg.channelId,
				messageId: msg.messageId,
				messageText: msg.content,
				replyToMessageId: msg.replyToMessageId,
			});
			result = looped.result;
			toolCalls = looped.toolCalls;
		} else {
			result = await deps.createRouter().generate({
				system: prompt.system,
				messages: prompt.messages,
				output: turnOutput,
				maxTokens: MAX_OUTPUT_TOKENS,
			});
		}
	} catch {
		result = {
			ok: false,
			error: externalServiceUnavailable({ service: "llm:unexpected" }),
		};
	}

	if (!result.ok) {
		const failedAt = deps.now();
		// await を挟まず同期で読み直し・適用・保存する（他チャンネルのターンとの競合を避ける）。
		const current = store.getState() ?? state0;
		const health = applyLlmFailure(
			current,
			store.getLlmFailureStreak(),
			failedAt,
		);
		store.setLlmFailureStreak(health.failureStreak);
		recordHealth(deps, msg, current, health, failedAt);
		return degraded(
			msg,
			result.error,
			Date.now() - started,
			health.enteredDegraded ? "entered" : null,
			toolCalls,
		);
	}

	const { output, model, usage, latencyMs, fallbackUsed } = result.value;
	// LLM の await の間に他チャンネルのターンが state を更新しうるため、最新値を読み直し、
	// await を挟まず同期で適用・保存する。LLM には絶対値を返させない。
	const at = deps.now();
	const before = store.getState() ?? state0;
	const stateUpdate = applyStateDelta(
		partnerId,
		before,
		output.emotion_delta,
		at,
	);
	if (stateUpdate.state !== before) store.putState(stateUpdate.state);
	const relBefore = store.getRelationship(partnerId, entityId) ?? rel0;
	const relUpdate = applyRelationshipDelta(
		relBefore.relationship,
		relBefore.accumulator,
		output.relationship_delta,
		at,
		profile.living_rhythm.lifestyle_day_boundary,
	);
	store.putRelationship(relUpdate.relationship, relUpdate.accumulator);

	if (stateUpdate.state !== before) {
		deps.background(
			deps.history.recordStateTransition({
				partnerId,
				before,
				after: stateUpdate.state,
				delta: stateUpdate.applied,
				reason: "turn_delta",
				sourceEventId: msg.eventId,
				occurredAt: at,
			}),
		);
	}
	const health = applyLlmSuccess(stateUpdate.state, at);
	store.setLlmFailureStreak(health.failureStreak);
	recordHealth(deps, msg, stateUpdate.state, health, at);
	if (relUpdate.applied.familiarity !== 0 || relUpdate.applied.trust !== 0) {
		deps.background(
			deps.history.recordRelationshipEvent({
				partnerId,
				entityId,
				delta: relUpdate.applied,
				summary: output.decision_summary,
				sourceEventId: msg.eventId,
				occurredAt: at,
			}),
		);
	}

	// 次のターンの prompt に載せるため、応答前に書き終える（background にしない）。
	// 失敗しても返信は止めず、audit に残す。
	let memory: NonNullable<TurnAuditData["memory"]>;
	try {
		memory = {
			outcomes: await deps.memory.processCandidates(
				{
					partnerId,
					speakerEntityId: entityId,
					speakerAliases: [msg.author.displayName, msg.author.id],
					sourceEventId: msg.eventId,
					now: at,
				},
				output.memory_candidates.map((c) => ({
					subject: c.subject,
					predicate: c.predicate,
					object: c.object,
					confidence: c.confidence,
					importance: c.importance,
					source: c.source,
					kind: c.kind,
				})),
			),
			error: null,
		};
	} catch (e) {
		memory = {
			outcomes: [],
			error: e instanceof Error ? e.message : "memory write failed",
		};
	}

	const messages = replyMessages(output);
	const replying = output.reply_policy === "reply" && messages.length > 0;

	// ignore のターンは会話に加わっていないので、Open Loop は追加も解決もしない。
	// 次のターンの prompt と audit に結果を載せるため、memory と同じく応答前に書き終える。
	let openLoopAudit: TurnAuditData["openLoops"] = null;
	if (replying) {
		try {
			const r = await deps.openLoops.process(
				{
					partnerId,
					entityId,
					channelId: msg.channelId,
					sourceMessageId: msg.messageId,
					now: at,
				},
				{
					candidates: output.open_loops.map((l) => ({
						summary: l.summary,
						importance: l.importance,
						dueAt: l.due_at,
						dueConfidence: l.due_confidence,
					})),
					resolveIds: output.resolved_open_loop_ids,
				},
			);
			openLoopAudit = {
				added: r.addedIds,
				resolved: r.resolvedIds,
				rejected: r.rejected.map((x) => x.reason),
				error: null,
			};
		} catch (e) {
			openLoopAudit = {
				added: [],
				resolved: [],
				rejected: [],
				error: e instanceof Error ? e.message : "open loop write failed",
			};
		}
	}

	// Open Loop と同じく、ignore のターンでは興味も意見も動かさない。
	let interestOpinionAudit: TurnAuditData["interestOpinion"] = null;
	if (replying) {
		try {
			const r = await deps.interestOpinion.process(
				{ profile, sourceMessageId: msg.messageId, now: at },
				{
					interests: output.interest_signals.map((s) => ({
						topic: s.topic,
						direction: s.direction,
						reason: s.reason,
					})),
					opinions: output.opinion_signals.map((s) => ({
						topic: s.topic,
						direction: s.direction,
						newStance: s.new_stance,
						reason: s.reason,
					})),
				},
			);
			interestOpinionAudit = { ...r, error: null };
		} catch (e) {
			interestOpinionAudit = {
				interests: { applied: [], rejected: [] },
				opinions: { applied: [], rejected: [] },
				error: e instanceof Error ? e.message : "interest/opinion write failed",
			};
		}
	}

	const common = {
		memory,
		openLoops: openLoopAudit,
		interestOpinion: interestOpinionAudit,
		state: { applied: stateUpdate.applied, rejected: stateUpdate.rejected },
		relationship: {
			entityId,
			applied: relUpdate.applied,
			rejected: relUpdate.rejected,
		},
		decisionSummary: output.decision_summary,
		model,
		fallbackUsed,
		usage,
		latencyMs,
		toolCalls,
		degradedTransition: health.recovered ? ("recovered" as const) : null,
		recall: recalled?.audit ?? null,
	};
	if (!replying) {
		return ignoreOutcome(msg, "llm", common);
	}

	deps.store.setLastPartnerReplyAt(msg.channelId, at);
	if (interjection) deps.store.setLastInterjectionAt(msg.channelId, at);
	// 実際の Discord message id は送るまで分からないため、仮の ID で文脈に残し、送信後に結び付ける。
	const replyId = newId();
	const partnerMessages = messages.map((content, i) => ({
		channelId: msg.channelId,
		messageId: `partner:${replyId}:${i}`,
		authorId: deps.partnerUserId,
		authorName: profile.display_name,
		isBot: false,
		isPartner: true,
		content,
		occurredAt: at.toISOString(),
	}));
	const reply = toReplyResponse({
		messages: partnerMessages.map((m) => ({
			content: m.content,
			partner_message_id: m.messageId,
		})),
		// 聞いた発話の messageId は Discord に無いので、返信の宛先にしない
		...(msg.modality === "text" ? { replyToMessageId: msg.messageId } : {}),
	});
	if (!reply) return ignoreOutcome(msg, "llm", common);
	return {
		intent: toBodyIntent(output, bodyState),
		voiceChannel: output.voice_channel,
		bodyState,
		partnerMessages,
		response: reply,
		audit: {
			inbound: inboundSummary(msg),
			decision: "reply",
			reason: "llm",
			degraded: false,
			errorType: null,
			face: {
				emotion: output.performance.emotion,
				showFace: output.show_face ?? null,
				avatar: false,
			},
			...common,
		},
	};
};

const degraded = (
	msg: InboundMessage,
	error: DomainError,
	latencyMs: number,
	degradedTransition: TurnAuditData["degradedTransition"] = null,
	toolCalls: ToolCallRecord[] = [],
): TurnOutcome =>
	ignoreOutcome(msg, "error", {
		degraded: true,
		errorType: error.type,
		latencyMs,
		degradedTransition,
		toolCalls,
	});

// 取得に失敗したら保留なしとして続ける。期限切れの保留は了承できないので載せず、expired にして残す。
const pendingLines = async (
	capabilities: TurnCapabilities,
	partnerId: string,
	msg: InboundMessage,
	now: Date,
) => {
	let open: readonly PendingOperation[];
	try {
		open = await capabilities.pending.listOpen(partnerId, msg.channelId);
	} catch {
		open = [];
	}
	const expired = expireDue(open, now);
	if (expired.length > 0) {
		try {
			await capabilities.pending.save(expired);
		} catch {
			// 保存に失敗しても、次のターンでまた expired にできる。
		}
	}
	const due = new Set(expired.map((op) => op.id));
	return open
		.filter((op) => !due.has(op.id))
		.map((op) => ({
			id: op.id,
			tool: op.tool,
			input: JSON.stringify(op.input),
			expiresAt: new Date(op.expiresAt),
		}));
};

// state の保存と D1 履歴の登録。変化がなければ何もしない。
const recordHealth = (
	deps: TurnDeps,
	msg: InboundMessage,
	before: PartnerState,
	health: LlmHealthUpdate,
	at: Date,
) => {
	if (health.state === before || !health.reason) return;
	deps.store.putState(health.state);
	deps.background(
		deps.history.recordStateTransition({
			partnerId: deps.profile.partner_id,
			before,
			after: health.state,
			delta: { mood: 0, energy: 0 },
			reason: health.reason,
			sourceEventId: msg.eventId,
			occurredAt: at,
		}),
	);
};

// 読みから保存まで await を挟まない（他チャンネルのターンとの競合を避ける）。seed 直後は減衰しない。
const loadDecayedState = (
	deps: TurnDeps,
	msg: InboundMessage,
	at: Date,
): PartnerState => {
	const stored = deps.store.getState();
	if (!stored) return seedState(deps, at);
	const decay = applyTimeDecay(stored, deps.profile.initial_state, at);
	if (decay.state === stored) return stored;
	deps.store.putState(decay.state);
	deps.background(
		deps.history.recordStateTransition({
			partnerId: deps.profile.partner_id,
			before: stored,
			after: decay.state,
			delta: decay.applied,
			reason: "time_decay",
			sourceEventId: msg.eventId,
			occurredAt: at,
		}),
	);
	return decay.state;
};

// 初回のみ。プロファイルの初期値を DO に永続化してから使う。
const seedState = (deps: TurnDeps, now: Date) => {
	const s = initialPartnerState(deps.profile, now);
	deps.store.putState(s);
	return s;
};

const seedRelationship = (deps: TurnDeps, entityId: string, now: Date) => {
	const relationship = initialRelationship(deps.profile, entityId, now);
	const accumulator = {
		day: lifestyleDay(now, deps.profile.living_rhythm.lifestyle_day_boundary),
		familiarity: 0,
		trust: 0,
	};
	deps.store.putRelationship(relationship, accumulator);
	return { relationship, accumulator };
};
