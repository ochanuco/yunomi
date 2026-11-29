# @yunomi/worker

## 構成

- 設定は `cloudflare.config.ts` のみ。`cf` CLI が読む。`--mode production` で本番（Worker `yunomi`、`yunomi.chanu.co`）、省略または `development` で開発（`yunomi-dev`、`yunomi-dev.chanu.co`）、`--mode local` でローカル専用（`yunomi-local`、ドメインなし）に切り替わる。local は deploy しない。workers.dev と preview URL は無効。
- `cf dev` / `cf build` の委譲先は `wrangler`（この package の devDependency）。Vite は使わない。
- `ANTHROPIC_API_KEY` は `bindings.secret()` で宣言のみ。ローカルは `.dev.vars` に書く（未設定でも `/health` は動く）。
- `/health` は認証を要求しない（Cloudflare Access 側で bypass）。それ以外は `src/auth/access.ts` が `Cf-Access-Jwt-Assertion`（RS256）を `ACCESS_TEAM_DOMAIN` の JWKS・`ACCESS_AUD`・issuer で検証する。`email` が `OWNER_EMAILS` にあれば owner、service token は `common_name` を `ACCESS_CALLERS` で `gateway` / `voice` / `ykm` / `working` に引く。`POST /v1/interfaces/discord/events` の発言（`discord.message.created`）と `POST /v1/partners/:partnerId/discord/sent` は `gateway` のみ。VC の口（`POST /v1/interfaces/discord/events` の発話 `discord.voice.utterance`、`POST /v1/interfaces/discord/voice-events`、`POST /v1/partners/:partnerId/discord/voice-connection`）と `GET /v1/partners/:partnerId/voice/socket` は `voice` のみ。記憶の口 `/v1/partners/:partnerId/working/memory` と出来事の口 `POST /v1/partners/:partnerId/working/events` は `working` のみ。
- ローカル開発の迂回: `ALLOW_DEV_CALLER=1` のとき、ヘッダ `x-yunomi-dev-caller: gateway|voice|ykm|working` でその呼び出し元として扱う。`ALLOW_DEV_CALLER` は `--mode local` だけが `"1"` にし、development / production は `"0"`。`pnpm --filter @yunomi/worker dev` は `cf dev --mode local`。`cf dev` はカスタムドメインがあると request.url を書き換えるため、host では判定しない。
- Worker 名・ホスト・D1 database id は `resources.ts` に集約し、`cloudflare.config.ts` と `scripts/deploy.sh` が読む。`cf` の D1 database id は全ゼロ UUID を拒否するため、infra Issue (#7) で実 UUID に差し替えるまで `00000000-0000-4000-8000-000000000000` を置いている。

## 型

`pnpm typecheck` は `cf workers types`（`.cloudflare/types/index.d.ts` を生成、ネットワーク不要）の後に `tsc`。`cloudflare.config.ts` の `Env` とworkerd のランタイム型が入るため `@cloudflare/workers-types` は不要。`cloudflare.config.ts` は worker を名前で参照する DO binding の型を推論できないので、`src/index.ts` で `DurableObjectNamespace<PartnerDO>` に絞っている。

## テスト

`vitest.config.ts` が `cloudflare.config.ts` を `@cloudflare/config` の `loadAndParseConfig` + `convertToWranglerConfig` で読み、`.wrangler/test/wrangler.json` を生成して `@cloudflare/vitest-plugin` に渡す（Wrangler 設定の手書きは無い）。plugin が必要とする DO の `migrations` を足し、secret / routes は落としている。D1 migration は `test/apply-migrations.ts` で適用する。`@cloudflare/config` は公式に unstable なので、破れたら miniflare binding のインライン指定に切り替える。

## D1 migration

`pnpm db:generate`（drizzle-kit、`migrations/NNNN_name.sql` のフラット配置は `cf d1 migrations apply` の既定 pattern `*.sql` と一致）。`pnpm db:migrate:local` は `cf dev` が使う `.wrangler/state` へ migration を適用する（`cf d1 migrations apply --local` は別の state を見るため使わない）。初回の `pnpm dev` の前に一度実行する。

## Partner DO

`PartnerDO`（`idFromName(partner_id)`）が会話状態を持つ。DO SQLite のテーブルは `src/do/schema.ts` の versioned migration でコンストラクタ内に作る。`handleDiscordMessage` と `handleVoiceUtterance` は dedupe（`processed_events`、7 日）、チャンネル単位の直列化（処理中に届いた発言は `recent_messages` に積み、完了後に最新 1 件だけ再判定、古い待機は `coalesced` で ignore）、`pipeline` の呼び出しを行う。`pipeline`・`now`・`capabilities` などはテストが `runInDurableObject` で差し替える seam。

入口（`runTurn`）は、bot の発言を捨てたあと、メンション・リプライ・3 分の継続枠・本文のプロファイルの呼び名（`aliases`）のどれかがあれば Sonnet の判定に回す。どれもない発言は、自分以外へのメンションかリプライなら `addressed_to_other`、ほかの人がいる場（ゆかりと bot を除く作者が 2 人以上）で、同じチャンネルで 30 分以内に割り込んでいれば `interjection_cooldown` で捨て、そうでなければ Haiku が「入る / 入らない」を判定する（`@yunomi/conversation` の `buildGatePrompt`）。判定には直近ログと新着に加えて、場の人数（ゆかりと bot を除く作者の数。ログでは bot の発言に（bot）と付ける）、ゆかりの state（mood・energy・presence。未作成なら初期値で、書き込まない）、発言者との関係（familiarity・trust の平均から 初対面 / 顔見知り / 親しい / とても親しい の段階を付け、数値を添える。既に entity があるときだけ読み、無ければ初めての相手として渡す。判定のために entity は作らない）を user メッセージで渡す。入らなければ `gate_rejected`（Haiku の理由は `decisionSummary`）、Haiku の失敗は `gate_failed` で黙り、`llm_health` には数えない。入る場合は Sonnet の通常判定に回り、reply したときだけ `channel_state.last_interjection_at` を記録する。

### もうひとりのパートナー

パートナーの bot はそれぞれ自分の Gateway から同じチャンネルの発言を受け取り、互いの発言も `author.is_bot=true` で届く。どの発言が自分のものかは、自分の bot の user id（下の表）だけで決める。もうひとりのパートナーの発言は `is_partner=0` の bot の発言として `recent_messages` に名前つきで残り、入口の `bot` で捨てるので返事はしない。bot の user id が分かっているもうひとりのパートナーがいるとき、入口は次の 2 つを、メンション・自分の呼び名・自分の発言へのリプライのない発言に、継続枠より先に当てる。

- もうひとりのパートナーの bot へのメンション、その発言へのリプライ、その呼び名を含む発言は `addressed_to_other` で捨てる。
- 宛先のない発言を受け持つのは、直近ログで最後に話したパートナー。もうひとりのパートナーのほうが後に話していれば `other_partner_floor` で捨てる。直近ログにどちらもいなければ、名簿の先頭（`yukarin`）が今までどおり継続枠と Haiku の判定に回し、ほかのパートナーは `other_partner_floor` で黙る。両方の DO が同じ直近ログから同じ答えを出すので、ふたりが同時に返事をしない。

ふたりともメンションされた発言には、ふたりとも返す。横で聞いた発言はターンに入らないので、記憶・Open Loop・関係の変化を作らない。あとで自分に宛てた発言に返すときは、Sonnet のプロンプトのチャンネルログで、もうひとりのパートナーの発言に（もうひとりのパートナー）と付け、本文の `<@id>` をその名前に置き換え、横で聞いた話として扱う指示のブロック（もうひとりのパートナー）を足す。このブロックは、チャンネルログか新着にもうひとりのパートナーが出てくるターンにだけ入る。Haiku の判定でも、その発言には（bot）ではなく（もうひとりのパートナー）と付ける。

| パートナー | bot の user id | bot の token |
| --- | --- | --- |
| `yukarin` | `PARTNER_DISCORD_USER_ID`（text。`resources.ts`） | `DISCORD_BOT_TOKEN`（secret） |
| `akarin` | `AKARIN_DISCORD_USER_ID`（text。`resources.ts`。production だけ値を持ち、ほかは空） | `AKARIN_DISCORD_BOT_TOKEN`（secret。production だけ宣言） |

token は返事の送信（下記）と添付の読み取りに、そのパートナーの bot のものを使う。token の無いパートナーは Gateway に `reply` を返す。

返事の送信は `DISCORD_SEND_FROM_WORKER`（text。dev・prod `1` / local `0`）が `1` で、そのパートナーの bot の token（Yukarin は secret `DISCORD_BOT_TOKEN`）があるときだけ Worker の身体が担う。`src/discord-rest.ts` が `CommunicationPort` を Discord REST で実装し（テキスト、入力中、multipart 添付。返信形式の `message_reference` は、返信先の発言のあとに partner 以外の発言が積まれているときだけ付け、1 対 1 の流れでは普通のメッセージで送る。429 は `retry_after` が 5 秒以内なら待って最大 2 回再送し、超えれば `RateLimited`）、PartnerDO が返事を自分で送って、得た message id を partner 発言に結び付ける。入力中はターン開始から 1.5 秒を超えて応答が遅いときだけ出し、8 秒ごとに続ける。このとき events の応答は `{ "action": "ack" }` で、送信に失敗しても `reply` は返さない（Gateway が重ねて送らないため）。条件を満たさないときは下記の `reply` を返し、Gateway が送る。secret は環境変数に置いて `scripts/deploy.sh` に渡すと `--secrets-file` で反映される（`.github/deploy/*.env.op` の 1Password 参照から `op run` が渡す）。

## LLM の trace（Langfuse）

会話のターン 1 回を Langfuse の trace 1 つにして、oci01 の Langfuse（project `main`）へ送る。`src/langfuse.ts` が OTLP/HTTP の JSON を組み立てて `POST ${LANGFUSE_URL}/api/public/otel/v1/traces` に fetch で送る。OpenTelemetry の SDK は使わず、依存を増やさない。

- root の観測（`turn`、`langfuse.observation.type` は `span`）の input は受けた発言、output は判定（`decision`・`reason`）と返事の本文。
- LLM の呼び出しは root の下の generation になる。`ModelRouter.withObserver` が provider の呼び出しごとに記録するので、入口の Haiku の判定（`gate_decision`）、返事（`turn_response`）、道具のループの往復（`turn_response.step`）、fallback した呼び出しがそれぞれ 1 つになる。model、入力（system・messages・道具の名前）、出力、token usage（`input`・`output`・`cache_read_input_tokens`・`cache_creation_input_tokens`）、開始と終了の時刻を持つ。失敗した呼び出しは level `ERROR` で、status message にエラーの type を書く。
- 全 span に `langfuse.environment`（`YUNOMI_ENV`。`development` / `production`）、trace name（`<partner_id>.turn`）、session（`<partner_id>:<channel_id>`）、user（発言者の Discord user id）を付ける。
- 画像の base64 と thinking の署名は中身を落とし、32,000 文字を超える文字列は切り詰める。
- 返事を送り終えてから `ctx.waitUntil` で送る。5 秒で打ち切り、失敗・2xx 以外・一部の span の拒否は `console.warn` に残すだけで、ターンの結果は変えない。LLM を呼ばなかったターン（自己発言、bot、まとめて捨てた発言）は送らない。
- 下の 4 つの secret のどれかが欠けていれば送らない（local とテストは送らない）。

| 設定 | 種類 | 値 |
| --- | --- | --- |
| `LANGFUSE_URL` | text | `https://langfuse.chanu.co`（`resources.ts`） |
| `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY` | secret | Langfuse の project `main` の API キー（Basic 認証）。1Password の `yunomi-worker` / `yunomi-dev-worker` の `langfuse_public_key`・`langfuse_secret_key` |
| `LANGFUSE_ACCESS_CLIENT_ID` / `LANGFUSE_ACCESS_CLIENT_SECRET` | secret | Langfuse の前に立つ Cloudflare Access の Service Token。ochoko のものとは別。1Password の `cf_access_langfuse_client_id`・`cf_access_langfuse_client_secret` |

4 つの secret は dev・prod とも宣言するので、deploy が必須として検査する。参照は `.github/deploy/*.env.op` に置き、`scripts/deploy.sh` が `--secrets-file` で反映する。

## 声の添付

返事のテキストを送ったあと、脳が `speak_aloud` を選んでいれば、身体が WAV を同じチャンネルに、その返事への返信として添付する。声はテキストの返事を待たせず、失敗してもテキストは届いている。`VOICE_ENABLED` が `1` で、下の設定と secret が揃い、`CommunicationPort`（Discord REST）があるときだけ動く。揃わないときは声を使わず、脳には「声を出せない」と伝える。使うプリセットは環境が `VOICE_REALIZATION` で選ぶ。プロファイルにない名前は警告を出して default（`yukari`）にする。

| 設定 | 種類 | 値 |
| --- | --- | --- |
| `VOICE_ENABLED` | text | dev・prod `1` / local `0` |
| `VOICE_REALIZATION` | text | 声のプロファイルのうち使う A.I.VOICE の実現方法の名前。dev `shizuku` / prod・local `yukari` |
| `OCHOKO_URL` | text | `https://ochoko.chanu.co` |
| `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET` | secret | ochoko を通る Cloudflare Access の Service Token |
| `AIVOICE_TOKEN` | secret | ochoko の Bearer token |

#### 器官

- `src/ochoko.ts`: `SpeechPort`。`POST ${OCHOKO_URL}/mcp` に MCP の `tools/call` `synthesize` を JSON-RPC で送り、audio の base64 を WAV に戻して `duration_ms` を読む。`GET /healthz` の `engine` を可用性にする（`ready` は ready、`starting` は waking、それ以外は unavailable、応答がなければ unreachable）。Tunnel の 502 は unreachable。
- `src/voice-organs.ts`: 可用性は ochoko の `/healthz` で決める。

応答は Valibot で検証し、HTTP のエラーは DomainError にする（401・403・Access の redirect は `PermissionDenied`、429 は `RateLimited`、5xx・通信失敗・ツールのエラーは `ExternalServiceUnavailable`、それ以外は `ValidationFailed`）。

#### 身体の状態

`src/do/voice.ts` の `VoiceBody` が、DO storage に最後の可用性（`voice:organ`）を持つ。ターンごとに、60 秒より古ければ取り直し、`deriveBodyState` で決めて `PromptInput.bodyState` に入れる。声が無効なら `unavailable`。

#### 段取り

| 可用性 | 動き |
| --- | --- |
| ready | 合成して添付する |
| asleep | 待ちに入れる（ochoko の `/healthz` は返さないが、waking と同じに扱う） |
| waking | 待ちに入れる |
| unavailable / unreachable | 声を諦める |

- 待ちは DO storage の `voice:pending:<返事の message id>` に、チャンネル id・本文・A.I.VOICE の値・期限（受け付けから 2 分）・試行回数を持つ。
- DO の alarm が 5 秒ごとに `alarm()` を呼び、可用性を取り直して、ready なら合成して添付する。期限を過ぎたら待ちを捨て、可用性を unavailable にして次のターンの脳に返す。待ちが残るかぎり次の alarm を入れる。
- 待ちは取り出せた側だけが処理するので、alarm が重なっても添付は 1 回になる。添付の失敗は再試行しない。合成の一時的な失敗は期限内で 3 回まで試す。

reply の応答には、DO が `recent_messages` に積んだ Yukarin 発言の id（`partner_message_id`、`partner:<uuid>`）を含める。Gateway が送信後に `POST /v1/partners/:partnerId/discord/sent`（body: `partner_message_id` / `channel_id` / `discord_message_id`、応答 `{ bound }`）を呼ぶと、DO はその行の `discord_message_id` に Discord id を保存する。以後 `reply_to_message_id` がその Discord id と一致する発言は、メンションなしでも Yukarin への返信として LLM 判定に進む。通知前の行や既存行は `discord_message_id` が NULL のままで、従来どおり動く。

## VC

VC は yunomi-voice（`apps/voice`、呼び出し元 `voice`）が受け持つ。yunomi-voice が VC の出入りと聞いた発話を送って応答を受け取り、テキストの発言のターンでできた指示は下の「声の指示の WebSocket」で押し出す。合成と再生は yunomi-voice が担い、Worker は判断と指示だけを返す。relay（呼び出し元 `gateway`）は VC を扱わない。

#### 状態

DO の SQLite の `voice_connection`（1 行: `voice_guild_id` / `voice_channel_id` / `voice_listening` / `voice_updated_at`）が、いま入っている VC と、そこで耳を開けているか（相手の声を受け取っているか）を持つ。同時に入れるのは 1 つ。`POST /v1/partners/:partnerId/discord/voice-connection`（body: `{ guild_id, channel_id | null, listening? }`、応答 `{ recorded: true }`）で yunomi-voice が実際に接続・切断したあと（と起動時に null で）報告したときだけ書き換わる。join の指示を返しただけでは変わらない。`listening` の省略と、`channel_id` が null の報告は「聞いていない」として覚える。プロンプトの「身体の状態」に、VC にいるか・この発言が VC のテキストチャットから来たか・VC で相手の声が聞こえるかを載せる。Admin API の status には出していない。

#### VC の出入りの判断（`POST /v1/interfaces/discord/voice-events`）

`discord.voice_state.updated` を DO に渡し、LLM を呼ばずに決める。応答は `voice_join` / `voice_leave` / `ignore`。判断は `console.info("voice decision")` に残し、audit には書かない（audit は発言ターンに紐づく）。

- ついて行く（`voice_join`）: ユーザーが人で `to_channel_id` があり、いまどの VC にもいない（または入っている VC に人がいない）。かつ関係の段階が「親しい」以上（`EntityResolver.find` で引き、未解決の人は entity を作らず対象外）、在席が `sleeping` / `busy` / `do_not_disturb` でなく、身体の状態が `unavailable` でない。`asleep` なら GPU 機を起こす。
- 出る（`voice_leave`）: 入っている VC（payload の `partner_channel_id`、無ければ DO の状態）に人が 0 人になったとき。ついて行く条件を満たせば、無人になった VC から移る `voice_join` を優先する。
- それ以外は `ignore`。

#### 発言への返事

脳の出力に `voice_channel`（`join` / `leave` / `stay`）がある。返事を送ったあと、DO は応答（Worker が送信済みなら `ack`、Gateway が送るなら `reply`）に `voice` を載せる。

- `join`: 発言者が VC にいて（`author_voice_channel_id`）、まだどの VC にもいない（または同じ VC にいる）ときだけ `voice.join`。満たさなければ黙って無視する。
- `leave`: VC に入っているとき `voice.leave`。
- VC のテキストチャットへの返事: 返事の送信に成功し、身体の状態が `unavailable` でなければ、`speak_aloud` に関わらず `voice.speak`（`channel_id` は VC、`text` は返事、`values` は WAV 添付と同じ `VOICE_REALIZATION` から作る値）を載せ、WAV は添付しない。`unavailable` ならテキストだけ。
- ほかのチャンネルは従来どおり（`speak_aloud` なら WAV を添付）。

#### 聞いた発話（`discord.voice.utterance`）

yunomi-voice が VC で聞き取った発話を、発言と同じ `POST /v1/interfaces/discord/events` に送る。応答（`ack` / `reply` / `ignore`）は `discord.message.created` と同じで、`type` で振り分ける。呼び出し元は、発話が `voice`、発言が `gateway` に限る。

- 重複: Discord の message id が無いので、Envelope の `event_id` で見る（`heardDedupeKey`）。再送ではチャットへの書き込みもターンも繰り返さない。
- 聞き取った文字: ターンの前に、身体が VC のテキストチャット（`channel_id` は VC）へ `表示名: 文字` の形（2000 コードポイントまで）で書く。書き込みは返事の送信と同じチャンネル単位の直列化の中で行うので、複数メッセージの返事の途中には入らない。`coalesced` で飛ばされた発話も、文字は届いた順に書く。Worker が送信を担わない環境では書かない。書けなくても（エラーでも例外でも）ターンは続ける。
- ターン: `heardToInbound` で VC での発言（`modality: "voice"`、`messageId` は `voice:<event_id>`）にし、割り込みの判定を通さず返事のターンに回す。相づちや独り言には、ターンの中で黙る（`ignore`）。黙ったときに残るのは聞き取った文字の書き込みだけ。
- 返事: 上の「VC のテキストチャットへの返事」と同じく、テキストと `voice.speak` で返す。`messageId` は Discord に存在しないので、返事は返信形式（`message_reference`）にせず、応答の `reply` にも `reply_to_message_id` を載せない。
- プロンプト: 新着の発言に、声で話したもので文字は聞き取り結果（聞き違いがありうる）だと添え、「身体の状態」でも VC で声で聞いた発言だと書く。`recent_messages` は `modality` を持ち（既存行は `text`）、後のターンの履歴でも聞いた発話に同じ注記を付ける。

```json
{
  "action": "ack",
  "voice": {
    "join": { "guild_id": "1", "channel_id": "7" },
    "leave": { "guild_id": "1" },
    "speak": { "channel_id": "7", "text": "おはよう", "values": { "engine": "aivoice", "preset": "...", "presetOverrides": {}, "masterOverrides": {} } }
  }
}
```

relay は応答の `voice` を読まない。

#### 声の指示の WebSocket（`GET /v1/partners/:partnerId/voice/socket`）

yunomi-voice（呼び出し元 `voice`）が PartnerDO につなぐ。Worker は認証と `Upgrade: websocket` を確かめて（`voice` 以外は 403、Upgrade なしは 426）、そのパートナーの DO に回す。DO は Hibernation API（`acceptWebSocket`、タグ `voice`）で受け、`ping` には `setWebSocketAutoResponse` で `pong` を返すので、つないだまま待つあいだ DO は起きない。つなぎ直すと古い接続は閉じ、開いているのは 1 本だけになる。

テキストの発言（`discord.message.created`）のターンで `voice` ができたとき、socket が開いていればそこへ次のメッセージ（`voiceSocketMessageSchema`）を送り、relay への応答から `voice` を外す。1 本も送れなければ応答に載せるが、relay はそれを読まないので、その指示は流れない。保存する応答も外したあとのものなので、再送で同じ指示は繰り返さない。聞いた発話と `voice-events` は今までどおり応答で返す。

```json
{
  "type": "voice.directive",
  "partner_id": "yukarin",
  "guild_id": "1",
  "channel_id": "7",
  "voice": { "speak": { "channel_id": "7", "text": "おはよう", "values": { "engine": "aivoice", "preset": "..." } } }
}
```

## State / Relationship

純粋なドメイン関数は `@yunomi/core` の `partner-state.ts`（`applyStateDelta` / `applyRelationshipDelta`、日次上限は `lifestyleDay` の JST 05:00 境界）。現在値は DO SQLite（`partner_state`、`relationships`）、履歴は D1（`state_transitions`、`relationship_events`）。D1 の履歴書き込みは `ctx.waitUntil` に載せて応答を待たせない。テストは `PartnerDO.flushBackground()` で完了を待つ。作者の entity 解決（`entities` / `external_identities`）は LLM 判定に進んだときに行う（Haiku の判定は既存の entity を読むだけ）。

`mood` と `energy` は時間経過でプロファイルの `initial_state` へ戻る（`applyTimeDecay`、指数減衰。半減期は mood が 48 時間、energy が 12 時間）。ターンの開始時に `state.updatedAt` からの経過が 30 分以上なら適用し、`state_transitions.reason` は `time_decay`。Relationship と `systemStress` / `degradedMode` / `presence` は動かさない。

LLM 障害は `degradedMode` / `systemStress` に自動で反映する（`applyLlmFailure` / `applyLlmSuccess`、閾値は `partner-state.ts` の定数）。LLM を呼んで失敗したターンだけが対象で、前段ルールで決まったターンや entity 解決の失敗は数えない。成功を挟まない連続失敗が 3 回で `degradedMode=true` かつ `systemStress` +0.2、以降 `degradedMode` 中の失敗は 1 回ごとに +0.1（上限 1.0）。LLM が 1 回成功すると `degradedMode=false`、連続失敗カウンタ（DO SQLite の `llm_health`）を 0 に戻し、`systemStress` を −0.1（下限 0）する。`degradedMode` 中の応答の振る舞いは変えない。遷移は `state_transitions.reason`（`llm_consecutive_failures` / `llm_recovered`。通常のターンは `turn_delta`）付きで残り、`degradedMode` が切り替わったターンの audit `detail_json.degradedTransition` に `entered` / `recovered` が入る。

## Memory

LLM の `memory_candidates` は D1 の `memory_candidates` に保存し、`decidePromotion`（`@yunomi/core`）の決定的な規則で `facts` に昇格する。話者を指す subject（`user` / `speaker` / 表示名 / Discord user id）以外は entity を解決できないため `pending` のまま `subject_text` に原文を残す。候補の `kind`（`lasting` / `episode`）は Fact の `decay_policy`（`standard` / `episodic`）に写す。prompt には話者の現行 Fact のうち、`standard` を importance 降順・observed_at 降順で上位 `PROMPT_FACT_LIMIT`（30）件、`episodic` を observed_at 降順で上位 `PROMPT_EPISODE_LIMIT`（30）件入れる。`episodic` は聞いた日を添え、JST の暦日で 3 日以上たったものは「前に聞いた話」に回す。書き込みは次のターンが読めるよう応答前に完了させる。

## 記憶の索引

`facts`・`work_notes`・会話ログを、意味検索（Workers AI の `@cf/baai/bge-m3` と Vectorize の `MEMORY_INDEX`）とキーワード検索（D1 の FTS5、trigram）で引けるようにする。引く関数は `src/memory-index/` の `searchVectors` と `searchKeywords` で、どちらも partner・種類・期間で絞った top-k を返す。

| 対象 | 索引に入れる単位 | 外れるとき |
| --- | --- | --- |
| `facts` | 現行の 1 行（`valid_to` と `superseded_by` が null） | 置き換え、期限、削除 |
| `work_notes` | 1 行 | 削除 |
| `conversation_messages` | `conversation_chunks` の塊 | 塊の元の発言の削除 |

- キーワード検索の文書は `memory_search_docs` で、元の表の trigger が書き、FTS5 の `memory_search_fts` がそれに追従する。書き込みの経路によらず、同じ文の中で索引が変わる。
- Vectorize は `memory_search_docs` を正として合わせる。書き込みの経路が変えた行を `IndexChangeListener` で知らせ、DO は `ctx.waitUntil` の background で、Working の口は Worker の `ctx.waitUntil` で埋め込みと upsert / delete を行う。応答は待たせない。
- Vectorize の id は `<kind>:<行 id>`、metadata は `partner_id`・`kind`・`source_id`・`at`（UTC の epoch ミリ秒）。`at` は facts が `observed_at`、work_notes が `created_at`、塊が anchor の `occurred_at`。
- 塊は、持ち主の発言のうちすぐ後に Partner の返事が続くものを anchor にし、anchor の前 30 分以内の持ち主と Partner の発言（最大 4 件）、anchor、続く返事をまとめる。持ち主以外の人の発言は入れず、その人への返事も塊にしない。持ち主は `OWNER_DISCORD_USER_ID` で決めるので、それを持たない環境では会話ログを索引に入れない。
- 会話ログの削除（`deleteConversationMessages`。日次 cron の保持期間切れ削除と Admin API の削除）は、行を消す前に対象の行を `removeConversationMessagesFromIndex` で索引から外す。anchor が消える塊は消し、それ以外は残りの発言で作り直して、Vectorize も合わせる。索引から外せなければ行を消さず、Admin API は 503 `index_failed` を返す。
- local mode は Vectorize と Workers AI の binding を持たず、FTS5 だけが動く。
- 既存データは `ykm memory-index rebuild`（`POST /admin/api/partners/:id/memory-index`）で入れる。会話ログを 1 チャンネルずつ塊にし、続けて `memory_search_docs` を 50 件ずつ埋め込む。何度実行してもよい。

### 連想

返事に進むと決まったターン（メンション、名前で呼ばれた、継続の窓の中、Haiku の判定が入ると決めた割り込み）でだけ、`src/memory-index/recall.ts` が索引を引いて Prompt の「ふと思い出したこと」に差し込む。返事に進まないターンでは埋め込みを呼ばない。

- 手がかりは直近の発言 2 件（bot を除く）と受信した発言。意味検索にはそれをつないだ文を、キーワード検索には漢字・カタカナ・ASCII の英数字が 3 文字以上続く語を渡す。
- 発言にある期間の表現（「去年の春」「先月」「3 日前」「GW」「この前の連休」など）は `src/memory-index/period.ts` の規則で JST の期間に直し、両方の検索の絞り込みにする。新しい発言から読み、最初に見つかった期間を使う。LLM は呼ばない。連休は土日・国民の祝日（振替休日と国民の休日を含む）・12/29〜1/3 が 3 日以上続く期間とする。
- 意味検索は cosine 類似度 0.6 以上のものだけを数え、キーワード検索の結果と RRF（k = 60）でまとめる。並べ方は `recallScore` だけで決まる。
- 固定の枠（`topFacts`）にある記憶は除き、最大 5 件を出す。facts と work_notes は話し相手のもの、会話の塊は持ち主が話し相手のターンで直近ログより前のものだけ。塊は頭の 300 文字を渡す。
- 差し込んだ記憶は、元の行（`facts`・`work_notes`・`conversation_chunks`）の `recall_count` を 1 増やし、`last_recalled_at` に時刻を入れる。応答は待たせない。
- 埋め込み・Vectorize・D1 が失敗するか 3 秒を過ぎたら、連想なしで返事を作る。audit の `recall` に差し込んだ記憶の `<kind>:<行 id>` と、失敗の種類を残す。
- Vectorize を持たない環境（local、テスト）はキーワード検索だけで引く。

## Working の記憶

mizuya の Working は `/v1/partners/:partnerId/working/memory` で Talking と同じ記憶を読み書きする。`working` の service token だけが使える。DO の turn を通さず D1 だけを触るので、関係性・状態・興味・意見・直近の会話履歴は動かない。要求と応答の形は [docs/working-memory-api.md](../../docs/working-memory-api.md) にある。

席の出来事（始めた・判断を仰いだ・終えた・失敗した）は `POST /v1/partners/:partnerId/working/events` で届く。これも `working` の service token だけが使える。D1 の `working_events` に席（`thread_id`）ごとの最新の 1 件を持ち、持っている出来事より古いものは捨てる。オーナーが話し相手のターンだけ「今の仕事」の区画に、動いている席と判断待ちの席、24 時間以内に終わった席を新しい順に 5 件まで出す。届いてもターンは起こさない。日次 cron が、終わってから 7 日を過ぎた行を消す。形は [docs/working-events-api.md](../../docs/working-events-api.md) にある。

Talking の prompt では、`work_notes` の decided と done の新しい `WORK_NOTE_PROMPT_LIMIT`（10）件を `仕事で決めたこと` / `仕事で終えたこと` の出来事として、facts の出来事と合わせて新しい順に並べる。出来事と同じく 3 日以上たったものは「前に聞いた話」に回る。

### 目標

オーナーの目標は `work_notes` の `kind = "goal"` に持つ。出来事の 10 件には混ぜず、オーナーが話し相手のターンだけ「オーナーの目標」の区画に open な目標を全件（id 付き）出すので、一覧を聞かれればその区画で答える。

- 会話からは道具 `goal_add`（`summary`）と `goal_close`（`id`、`status: achieved | dropped`）で足す・閉じる。category は `goal_write`（Yukarin と Akarin の profile で `auto`）。`OWNER_DISCORD_USER_ID` があれば `defaultCapabilities` が登録し、話し手の Discord user id から entity を引いて書く。
- 重複・上限・見つからない（`duplicate` / `limit` / `not_found`）は失敗にせず、結果の `status: "not_done"` と `reason` で返してモデルに言い分けさせる。D1 に届かないときだけ `ExternalServiceUnavailable`。
- Audit の `toolCalls` の要約に目標の文面は入れない。
- mizuya の Working の席は記憶の口で同じ目標を読み書きし、朝会と見回りの材料にする。

### 見張り

オーナーに頼まれた見張りは D1 の `watches` に持つ。1 件は、何を探すか（`query`、条件ごと 1 行）、どこを見るか（`sources`、店の名前か URL の配列。空なら普通の検索）、間隔（`interval_minutes`）か調べる時刻の cron 式（`schedule`、日本時間で読む 5 項目。どちらか一方だけを持ち、もう一方は null）、いつまで（`until_at`。null は期限なし）、前に知らせたもの（`seen`）、前に調べた時刻（`last_checked_at`）を持つ。調べて知らせるのは mizuya の Working で、受付が見張りごとに Dkron のジョブを置いて間隔か cron 式どおりに席を立てる。Worker は持つだけ。

- 会話からは道具 `watch_add`（`query` / `sources` / `interval_hours`（1 〜 168）/ `schedule`（cron 式。発火の間隔が 30 分未満のものは落とす）/ `until`）と `watch_stop`（`id`）で登録・停止する。仕事の席からは Working の記憶の口（`yunomi-memory watch-add` / `watch-stop`）で同じ検証と保存を通して登録・停止する。category は `watch_write`（Yukarin と Akarin の profile で `auto`）。`OWNER_DISCORD_USER_ID` があれば `defaultCapabilities` が登録する。過去の期限は検証で落とす。
- 動いている見張りは 1 人 `ACTIVE_WATCH_LIMIT`（10）件まで。同じ `query` の見張りは重ねない。重複・上限・見つからないは目標と同じく `status: "not_done"` と `reason` で返す。
- オーナーが話し相手のターンだけ「見張り」の区画に、動いている見張りを id・場所・間隔か cron 式・期限付きで出す。
- 期限を過ぎた見張りは読み出しから外れるだけで、行は `active` のまま残る。

### 仕事の依頼

オーナーが会話で頼んだ仕事は、道具 `work_request`（`title` 1 行 100 字まで、`request` 2000 字まで）で mizuya の Working に渡す。category は `work_request`（Yukarin と Akarin の profile で `auto`）なので、呼んだその場で `POST ${MIZUYA_URL}/working/requests` を 1 回呼ぶ。

- 送る本文は `request_id`（UUID v7）、`partner`、`title`、`request`、`requested_by`（了承したオーナーの Discord user id）、`context_url`（依頼した発言へのリンク。VC の発話からなら null）。
- 認証は mizuya の Cloudflare Access のサービストークン（`CF-Access-Client-Id` / `CF-Access-Client-Secret`）。2xx を受け付けとし、400 は `ValidationFailed`、401 / 403 は `PermissionDenied`、429 は `RateLimited`、ほかは `ExternalServiceUnavailable`（5xx と接続の失敗だけ retryable）でモデルに返す。
- 結果は会話で待たない。Working が席を開くと、その出来事が「今の仕事」に届く。
- `MIZUYA_URL`、2 つの secret、`OWNER_DISCORD_USER_ID` が揃っているときだけ `defaultCapabilities` が登録する。`ownerOnly` の道具なので、オーナー以外のターンでは道具の一覧にも出さない。
- Audit の `toolCalls` の要約に件名や本文は入れない。

## Open Loop

会話中の未解決の話題・あとで聞き返したい続き（結果待ち、相手自身の予定、困りごとの続き）。タスクやリマインダーではなく、今回は抽出・保存・解決の記録までで、フォローアップ発話や期限の評価はしない（`follow_up_interval_hours` と `last_followed_up_at` は常に null）。

LLM の応答は `open_loops`（`summary` / `importance` / `due_at` / `due_confidence`、不在は空配列か null）と `resolved_open_loop_ids` を返す。D1 の `open_loops` に保存し、`reply` で終わったターンだけが対象になる。前段ルールで決まったターン、LLM の `ignore`、LLM 障害（degraded）では追加も解決もしない。書き込みは次のターンの prompt に載るよう memory と同じく応答前に完了させ、失敗しても返信は止めず audit の `error` に残す。

- 検証と重複排除は `@yunomi/core` の `open-loop.ts`。数値は clamp せず範囲外の候補を捨てる。`summary` は NFKC・小文字化・空白圧縮した値が、同じ partner・entity の open な行と同じなら追加しない。1 ターンの追加は `OPEN_LOOP_MAX_PER_TURN`（2）件、entity あたりの open は `OPEN_LOOP_MAX_OPEN_PER_ENTITY`（20）件まで。
- prompt には話し相手の open な行を importance 降順（同点は新しい順）で `OPEN_LOOP_PROMPT_LIMIT`（5）件、id 付きで入れる。LLM が返した `resolved_open_loop_ids` のうち、その entity の open な行だけを `resolved`（`resolved_at` 付き）にする。他人の行、open でない行、存在しない id は無視する。
- 解決を先に適用するので、同じターンで片づいた分の枠は追加の上限判定に使える。同時に走る別チャンネルのターンが同じ summary を同時に追加した場合の二重登録は防がない。

## Interest / Opinion

Yukarin の興味（Interest）と意見（Opinion）。初期値は `partners/yukarin/profile.yaml` の `interests` / `opinions` で、D1 の `interest_states` / `opinion_states`（PK は partner_id + topic）に行が無い topic はその初期値として扱う。読み出し時に初期値で補い、初回の変化で行を作る。変化の履歴は `interest_changes` / `opinion_changes`（before / after、reason、`source_message_id`、生活日）に残す。

LLM の応答は `interest_signals`（最大 2 件。`topic` / `direction` が `up` か `down` / `reason`）と `opinion_signals`（最大 1 件。`topic` / `direction` が `strengthen` / `weaken` / `shift` / `new_stance`（`shift` のときだけ、他は null）/ `reason`）を返す。LLM が返すのは向きだけで、大きさは `@yunomi/core` の `interest-opinion.ts` の定数で決める。`topic` はプロファイルにあるキーだけ有効で、未知の topic は捨てる。`reply` で終わったターンだけが対象で、前段ルールで決まったターン、LLM の `ignore`、LLM 障害（degraded）では何もしない。書き込みは次のターンの prompt に載るよう応答前に完了させ、失敗しても返信は止めず audit の `interestOpinion.error` に残す。

- Interest: 1 シグナルで score が `INTEREST_SIGNAL_STEP`（0.03）動く。同じ topic の生活日あたりの純変化は `INTEREST_DAILY_CAP`（±0.1）、baseline からの乖離（`learned_delta`）は `INTEREST_LEARNED_DELTA_CAP`（±0.3）まで。score は 0〜1。上限の残りが 1 ステップに満たないときは残り分だけ動く。
- Opinion: `strengthen` / `weaken` は confidence を `OPINION_CONFIDENCE_STEP`（0.05）×（1 − stability）だけ動かす。`shift` は confidence を同じだけ下げ、その結果が `OPINION_SHIFT_THRESHOLD`（0.25）を下回り、かつ `new_stance` があるときだけ stance を置き換えて confidence を `OPINION_SHIFT_RESET_CONFIDENCE`（0.4）にする。同じ topic は生活日に `OPINION_MAX_CHANGES_PER_DAY`（1）回まで。`reasons` は新しい `reason` を足して `OPINION_REASONS_MAX`（5）件に保ち、stance を置き換えたときは置き換えの reason だけにする。`source_memory_ids` は今は常に空。
- 適用しなかったシグナルは audit の `interestOpinion.{interests,opinions}.rejected` に `unknown_topic` / `limit` / `daily_cap` / `learned_cap` / `no_change` で残す。適用したものは `applied` に before / after が入る。日次の集計は履歴テーブルから読むため、同時に走る別チャンネルのターンが同じ topic を同時に更新すると、上限をわずかに超えることがある。
- prompt には現在の Interest（score の降順、全件）と Opinion（全件。confidence を「強く思う（0.7 以上）/ そう思う（0.4 以上）/ 迷っている」で示す）を、topic のキー付きで state・relationship の後ろに入れる。persona と静的ルールだけが cache 対象で、この 2 ブロックは cache の外に置く。

## Audit

1 メッセージにつき `audit_events`（D1）へ 1 行を書く。自己発言は書かない。書き込みは `#background`（`ctx.waitUntil`）に載せ、`flushBackground()` が待つ。思考過程は持たず、判断サマリ・モデル・fallback・token・latency・受信本文と、state / relationship / memory / openLoops / toolCalls の詳細（`detail_json`）だけを残す。`created_at` が `AUDIT_RETENTION_DAYS`（30）より古い行は、毎日 04:17 JST（`17 19 * * *` UTC）の `scheduled` が削除する。

### 日次 KPI

`scheduled` は削除の前に `audit_events` を生活日（JST 05:00 境界）単位で集計し、`audit_daily_kpis`（主キー `(partner_id, day)`）へ upsert する。集計に失敗したら削除しない。列は turns / replies / ignores / errors（`error_type` あり）/ degraded / fallback_used / reply ターンの latency p50・p95（nearest-rank、reply が無い日は null）/ input・output・cache_read・cache_write tokens の合計。進行中の生活日は含めず、直近 `KPI_RECOMPUTE_DAYS`（7）日分の確定済みの日を毎回再集計する。upsert なので何度走らせても同じ結果になり、cron の失敗で取りこぼした日も 7 日以内なら拾える。cron は 04:17 JST（生活日の境界の前）に走るため、ある生活日が集計されるのは翌日の cron になる。保持期間（30 日）内の過去分の遡及集計はしない。

## 会話ログの保持と削除

`conversation_messages` は返事をしたターンの会話本文を持つ。持ち主（`OWNER_DISCORD_USER_ID` と `author_id` が一致する発言）と Partner 自身の発言（`is_partner`）は無期限に残し、それ以外の発言は `occurred_at` が `CONVERSATION_RETENTION_DAYS`（90）日より前になると、毎日 04:17 JST の `scheduled` が audit 削除の後に消す。`OWNER_DISCORD_USER_ID` が無い環境（development）では消さない。

行を消す処理は `src/conversation-log.ts` の `deleteConversationMessages` だけが持ち、消した行の id を返す。会話ログから作るものを追従させるときはこの id を使う。

消した操作は `maintenance_events` に 1 行残す。持つのは `kind`（`conversation_log_retention` / `conversation_log_delete`）、`actor`（`cron` / `owner` / `ykm`）、`deleted_count`、`created_at` だけで、本文・条件・メッセージ ID は持たない。保持は無期限。cron は消した件数が 0 の日は書かない。

`POST /admin/api/partners/:partnerId/conversation-log/delete` は owner と `ykm` だけが使える（`gateway` は 403）。

| body の項目 | 意味 |
| --- | --- |
| `from` / `to` | オフセット付きの ISO 8601。`occurred_at` で比べ、`from` は含み `to` は含まない |
| `channel_id` | チャンネル |
| `message_ids` | `message_id` か `discord_message_id` が一致する行。1 から 40 件 |
| `dry_run` | true なら消さず、件数だけを返す。`maintenance_events` にも書かない |

指定した条件をすべて満たす行を消し、`{ dry_run, count }` を返す。条件が 1 つも無ければ 400 `empty_criteria`、`from` が `to` 以降なら 400 `invalid_range`、形が違えば 400 `validation_failed`。

## Admin API

`/admin/api/partners/:partnerId/{status,relationships,memory,open-loops,interests,opinions,audit,kpis}` は読み取り専用（Snapshot は次節）。owner と `ykm` だけが使える（`gateway` は 403、JWT なしや不正は 401）。`memory` は `kind=facts|candidates`。Fact は既定で置き換え済み（`superseded_by` あり）と期限切れ（`valid_to` が現在以前）を除き、`include=all` で全件を返す。`open-loops?status=open|all`（既定 `open`）は Open Loop を新しい順に返し、`all` は resolved / dropped も含める。`interests`（score の降順）と `opinions`（プロファイルの定義順）は現在値で、行の無い topic は初期値を返し、各行に `source: "profile" | "learned"` が付く。`audit` は新しい順で `since` を取れる。`kpis?days=N`（既定 30、1 から 365）は現在の生活日から遡った N 日の確定済み KPI を新しい日から返す。一覧は `limit`（既定 50、最大 200）と、`created_at` と `id` から作る base64url の不透明な `cursor` でたどる。応答の型とスキーマは `@yunomi/admin-contract`。state と relationship の現在値は DO、それ以外は D1 から返す。

## Partner Snapshot

Yukarin の長期記憶と現在値の時点コピー。日次バックアップと、prod から dev への seed に使う。実データなので、リポジトリには Snapshot・テスト鍵以外の鍵・seed を置かない（`*.age` と `/snapshots/` は `.gitignore`）。

#### 中身

JSON（`schema_version` 6、`@yunomi/admin-contract` の `SnapshotSchema`）。`snapshot_id`（UUID v7）/ `partner_id` / `env` / `created_at` に加えて次を持つ。行は `partner_id` を持たない。

- `d1`: `entities` / `external_identities` / `facts` / `memory_candidates` / `open_loops` / `interest_states` / `opinion_states` / `work_notes` / `watches`。`entities` と `external_identities` は partner を持たないので全行
- `do`: `state`（`partner_state`）と `relationships`（日次累積の `acc_*` を含む全列）

含めない: `audit_events`・`audit_daily_kpis`・履歴（`state_transitions` / `relationship_events` / `interest_changes` / `opinion_changes`）、DO の `recent_messages`（会話本文）・`processed_events`・`channel_state`・`entity_cache`・`llm_health`、secret。会話要約は未実装で項目が無い。D1 の対象列は `src/snapshot.ts` の `D1_SNAPSHOT_TABLES` で、テストが実スキーマとの一致を確かめる。

#### 保存

JSON → gzip（`CompressionStream`）→ age（`age-encryption`、公開鍵方式）。Worker は recipient だけを持ち、復号できない。R2 の binding は `SNAPSHOTS`、キーは `snapshots/<partner_id>/<snapshot_id>.json.gz.age`、`customMetadata` に `schema_version` / `created_at` / `env`。bucket は `resources.ts` の mode ごとの値（development は `yunomi-dev-snapshots`、production は `yunomi-snapshots`、local は `yunomi-local-snapshots`）で、事前に作る。

recipient は `SNAPSHOT_AGE_RECIPIENT`（`resources.ts` の `snapshotAgeRecipient`、公開鍵なので commit する）。秘密鍵は 1Password（`op://Personal/yunomi-dev-snapshot/age_snapshot_key`、`op://Personal/yunomi-snapshot/age_snapshot_key`）にあり、リポジトリにも Worker にも置かない。local mode はテスト用の鍵ペアで、identity は `test/snapshot-keys.ts`。

`scripts/deploy.sh` は recipient が `AGE_RECIPIENT_PATTERN`（`age1` + bech32 の 58 文字）に合わなければ失敗する。プレースホルダや秘密鍵の取り違えがここで止まる。パターンと各 mode の値の整合は `test/snapshot.test.ts` が確かめる。

#### 作成と削除

毎日 04:17 JST の `scheduled` が、KPI 集計・audit 削除より前に Snapshot を作り、`SNAPSHOT_RETENTION_DAYS`（30）より古いものを `customMetadata.created_at` で削除する。作成・削除の失敗は `console.error` に残すだけで、KPI 集計と audit 削除は続ける。手動作成は `POST /admin/api/partners/:partnerId/snapshots`。

#### API

owner と `ykm` だけが使える（`gateway` は 403、JWT なしや不正は 401）。

- `GET .../snapshots`: `{ items: [{ id, created_at, size, schema_version, env }] }`（新しい順）
- `POST .../snapshots`: 作成して 201 と同じ形の 1 件を返す
- `GET .../snapshots/:snapshotId`: 暗号化済みの blob（`application/octet-stream`）をそのまま返す。無ければ 404
- `POST .../snapshots/restore`: body は復号済みの Snapshot JSON。`YUNOMI_ENV=production` では 403 `restore_disabled_in_production`。検証に失敗すれば 400、`partner_id` の不一致や DB の失敗は 422。成功すると `{ snapshot_id, source_env, counts }`

restore は対象 partner の `facts` / `memory_candidates` / `open_loops` / `interest_states` / `opinion_states` / `work_notes` / `watches` を削除して Snapshot の行で入れ直し（`D1Database.batch`、失敗すれば全体を戻す）、DO の `partner_state` / `relationships` を transaction で置き換える（`entity_cache` は捨てる）。`entities` と `external_identities` は履歴テーブルから参照されるため、消さずに upsert する。D1 と DO をまたぐ atomic はなく、D1 を先に書く。途中で止まったら同じ Snapshot でもう一度 restore する。`schema_version` 1 から 5 の Snapshot も受け付ける。v1 は `work_notes` を持たないので、その restore では `work_notes` を消さずに残す。v2 の `work_notes` は目標の列（`status` / `closed_at`）を持たないので、null で入れる。v3 は `watches` を持たないので、その restore では `watches` を消さずに残す。v5 までの `facts` と `work_notes` は想起の記録（`recall_count` / `last_recalled_at`）を持たないので、0 と null で入れる。audit・KPI・履歴と `recent_messages` は触らない。restore は Discord や外部サービスを呼ばない（テストで `fetch` の未呼び出しを確認）。1 回ごとに `{"event":"snapshot_restore", snapshot_id, source_env, counts}` を `console.log` に 1 行残す。

#### seed の運用

dev が外部へ作用しないことは、既存の dev / prod 分離（別 bot・別 Worker・別 Access）で担保する。手順は `apps/cli/README.md`。

## 道具（Google カレンダー）

オーナーのメインカレンダーの確認と、了承を挟んだ予定の登録を、ターンの道具として持たせる。次の 5 つがすべて揃っているときだけ `src/capabilities.ts` の `defaultCapabilities` が道具を組み立て、どれか欠けていれば（dev を含め）今までどおり道具なしで返事を作る。dev の Worker には Google の認証情報を置かない。

| 設定 | 種類 | 値 |
| --- | --- | --- |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `GOOGLE_REFRESH_TOKEN` | secret | Google の OAuth クライアントと、`calendar.events` の refresh token |
| `GOOGLE_PLACES_API_KEY` | secret | 場所の検索（Places API (New) の Text Search）の API キー |
| `GITHUB_TOKEN` | secret | GitHub の Issue / PR の読み取り（`github_read`）の token。fine-grained PAT で、対象 repo の Issues と Pull requests を Read-only にする |
| `GITHUB_DEFAULT_REPO` | var | `github_read` が repo を省略されたときに読む repo（`ochanuco/yunomi`） |
| `CHATSUMI_ACCESS_CLIENT_ID` / `CHATSUMI_ACCESS_CLIENT_SECRET` | secret | 貼られた URL のページを読む（`web_fetch`）ための chatsumi の Cloudflare Access のサービストークン。2 つがそろっているときだけ登録する |
| `CHATSUMI_URL` | var | chatsumi の origin（`https://chatsumi.chanu.co`） |
| `LIFELOG_ACCESS_CLIENT_ID` / `LIFELOG_ACCESS_CLIENT_SECRET` | secret | ライフログを読む（`lifelog_recent`）ための lifelog の Cloudflare Access のサービストークン。2 つがそろっているときだけ登録する |
| `LIFELOG_URL` | var | lifelog の origin（`https://lifelog.chanu.co`） |
| `MIZUYA_ACCESS_CLIENT_ID` / `MIZUYA_ACCESS_CLIENT_SECRET` | secret | 仕事を渡す（`work_request`）ための mizuya の Cloudflare Access のサービストークン。1Password の `cf_access_mizuya_client_id` / `cf_access_mizuya_client_secret` |
| `MIZUYA_URL` | var | mizuya の Worker の origin。`resources.ts` の mode ごとの `mizuyaUrl` で、production だけが `https://mizuya.chanu.co` を持つ。空なら `work_request` を登録しない |
| `HOME_ASSISTANT_TOKEN` | secret | 家の状態を読む（`home_state`）ための Home Assistant の long-lived access token。Yukarin 用の管理者でないユーザーで発行する |
| `HOME_ASSISTANT_URL` / `HOME_ENTITY_IDS` | secret | Home Assistant の origin と、`home_state` が読む entity ID（カンマ区切り）。Home Assistant には entity 単位の権限がないため、読める範囲はこの一覧で絞る |
| `GOOGLE_CALENDAR_ID` | secret | 予定を読み書きするカレンダー。prod はオーナーのメインカレンダー（`primary`） |
| `OWNER_DISCORD_USER_ID` | secret | 道具を使えるオーナーの Discord user id。それ以外の発言者の呼び出しは gate が拒否する |

- 5 つの secret は production mode だけが `cloudflare.config.ts` で宣言する。宣言した secret は deploy が必須として検査するため、値を置かない dev で宣言すると deploy が通らない。参照は `.github/deploy/production.env.op` だけに置き、`scripts/deploy.sh` が `--secrets-file` で反映する。
- 保留中の操作（確認待ちの登録）は DO の SQLite の `pending_operations` に持つ（`src/do/pending-store.ts`）。提案から 10 分で期限が切れ、ターンの頭で保留を読むときに期限切れのものを `expired` にして保存する。解決した行は消さない。
- 道具の呼び出しは、ターンの Audit の `toolCalls` に残る。`audit_events.kind` は増やさない。

### 添付ファイルの読み取り

Gateway が送る添付のメタデータ（名前・種類・大きさ）は、新着メッセージの後ろに `- 添付1: haircut.jpg（image/jpeg、1.2MB）` の形でプロンプトに出る。中身は自動では開かず、発言者が読む・見るよう明示したときだけ道具 `read_attachment`（category `attachment_read`、`auto`）で読む。入力は `message`（`current` = 新着メッセージ、`reply` = 返信先）と `index`（1 始まり）。

- `DISCORD_BOT_TOKEN` があれば `defaultCapabilities` が登録する。`packages/capabilities` の `createDiscordAttachmentAdapter` が、呼び出しのたびに `GET /channels/{channel}/messages/{id}` でメッセージを取り直し（CDN の URL は署名つきで期限が切れる）、得た URL から取得する。bot には対象チャンネルの View Channel と Read Message History が要る。
- 読めるのは画像（jpeg・png・gif・webp。上限 5MB）とテキスト（UTF-8。上限 200KB、返すのは先頭 20,000 文字まで）。`content_type` と拡張子の両方で種別を決め、画像は先頭バイトでも確かめる。PDF などは `unsupported_type`、上限超過は `too_large`、メッセージや番号がなければ `not_found` を結果として返し、モデルが相手に説明する。Discord や CDN への通信の失敗は `ExternalServiceUnavailable`。
- 画像は結果の JSON に入れず、`CapabilityResponse.images` → `GateResult.images` → `ToolResult.images` と運び、`ClaudeProvider` が `tool_result` の content に base64 の `image` ブロックとして載せる。
- 添付の中身は保存しない。Audit には道具を使った事実とファイル名・種類・大きさだけが残る。

### LLM スキーマの事前確認

道具の入力スキーマは `output_config.format`（ターン出力の JSON schema）と合算されて文法にコンパイルされ、大きすぎると Anthropic が 400 `The compiled grammar is too large` を返す。そのため道具は strict なしで送り、入力は gate が Valibot で再検証する。モックでは検出できないので、道具やターン出力のスキーマを足す・変えるときは、マージ前に本番と同じ形のリクエストを実 API に送って確かめる。

```sh
ANTHROPIC_API_KEY=... pnpm --filter @yunomi/worker check:llm-schema
```

`scripts/check-llm-schema.ts` が、本番が登録しうる全道具（`defaultCapabilities` の env には依存しない）と `turnOutput` を、Sonnet（server-side fallback の beta つき）と Haiku の両方に送る。400 のときは API のエラー本文を出して終了コード 1 で終わる。API キーが要るので CI や `turbo test` には入れていない。

## Admin Web の配信

`/admin/` 配下は `apps/admin` のビルド成果物を返す。`cloudflare.config.ts` の `assets` が配信ディレクトリを指定できないため、`scripts/embed-admin.ts` が `../admin/dist` を `src/generated/admin-assets.ts`（git 管理外）に埋め込み、`src/admin/static.ts` が返す。`typecheck` / `test` は未ビルドなら空で生成し、`build` は `dist` が無いと失敗する。詳細は `apps/admin/README.md`。

## デプロイ（dev）

`.github/workflows/deploy-dev.yml` が main への push と手動実行で dev に反映する。`pnpm turbo typecheck test` の後、`op run --env-file=.github/deploy/dev.env.op -- scripts/deploy.sh development` を実行する。

`scripts/deploy.sh <development|production>` の流れ:

1. `resources.ts` から D1 id と `snapshotAgeRecipient` を読む。D1 id がプレースホルダのままなら #7 を案内して失敗し、recipient が age の公開鍵の形式でなければ失敗する。
2. `cf d1 migrations apply <id> --dir migrations`（remote）。production では前後を `scripts/d1-guard.mjs` が見張る: 未適用の migration があれば適用前の Time Travel bookmark と復元コマンドを Job Summary に出し、適用後に行が減ったテーブルがあれば Worker を出さずに止める。行を消す migration は `-- deploy: allow-row-loss <table>` を本文に書く
3. `cf deploy --mode <mode>`。`ANTHROPIC_API_KEY` が環境にあれば `--secrets-file`（権限 600 の一時 `.env`、終了時に削除）で渡す。`cf workers secrets update` は `--text` しか持たず値が argv に載るため使わない。
4. `https://<host>/health` を最大 10 回（6 秒間隔）確認する。

#### 事前に人手で用意するもの

- GitHub Environment `dev` と、その secret `OP_SA_DEPLOY`（vault `gh-deploy` を読む 1Password Service Account の token）
- 1Password vault `gh-deploy` の item `cloudflare-workers`（Cloudflare API token）と `yunomi-dev-worker`。`OWNER_EMAILS` は prod の `yunomi-worker` から読む。参照は `.github/deploy/dev.env.op`
- dev の D1 を作り、`resources.ts` の `development.d1Id` を実 UUID にする
- R2 bucket `yunomi-dev-snapshots` を作る

#7 が終わるまで、このパイプラインは D1 id のガードで失敗する（`OP_SA_DEPLOY` 未設定でも 1Password 認証で失敗する）。

## デプロイ（prod）

`.github/workflows/deploy.yml` は main への push で動く。承認が要るのは、前回の記録がない・ロールバック・追加だけでない D1 migration（`DROP` や `DELETE`、テーブルの作り直しなど）を含むときだけで、Environment `production-approval` で止まる。何が出るかと承認の要否は、run の `plan` ジョブの Job Summary に出る。手動実行（入力 `ref`、既定 `main`）はロールバック用で、main か main 上のコミット SHA に限る。共有 workflow（`ochanuco/.github` の `deploy.yml`）を `apps/worker` で呼び、`op run` 経由で `scripts/deploy.sh production` を実行する。typecheck / test は走らせない（main は `CI` を通っている前提）。production の D1 migration はデプロイが適用する。

#### 事前に人手で用意するもの

- GitHub Environment `production`（承認なし）と `production-approval`（Required reviewers だけを持ち、secret は持たない）。secret `OP_SA_DEPLOY` は vault `gh-deploy` だけを読む 1Password Service Account `github-deploy` の token（ochanuco の repo の本番デプロイで共用）
- 1Password vault `gh-deploy` の item `cloudflare-workers`（Cloudflare API token、全 repo で共用）と `yunomi-worker`。参照は `.github/deploy/production.env.op`
- prod の D1 を作り、`resources.ts` の `production.d1Id` を実 UUID にする
- R2 bucket `yunomi-snapshots` を作る

#### dev / prod 分離チェックリスト

- D1: `yunomi-dev` と `yunomi` で別 database（別 UUID）
- Worker / DO namespace: `yunomi-dev` と `yunomi`（DO は Worker 単位で分かれる）
- ホスト: `yunomi-dev.chanu.co` と `yunomi.chanu.co`
- Discord bot: 別アプリ・別 token（Gateway の `.env.dev` / `.env.prod`）
- Anthropic API key: 別 key（既定モデルは prod が Sonnet）
- Cloudflare Access: app・AUD・service token を別にする（`cloudflare.config.ts` の `ACCESS_AUD_*` / `ACCESS_CALLERS_*`）。dev の token で prod に入れない
- 1Password: どちらも vault `gh-deploy` で、item を `yunomi-dev-worker` と `yunomi-worker` に分ける
- GitHub Environment: `dev`（承認なし）/ `production`（承認なし）/ `production-approval`（承認必須。plan が危ないと判定したときだけ使う）
