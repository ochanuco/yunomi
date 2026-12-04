# 声と VC

## 声の添付

返事のテキストを送ったあと、脳が `speak_aloud` を選んでいれば、身体が WAV を同じチャンネルに、その返事への返信として添付する。声はテキストの返事を待たせず、失敗してもテキストは届いている。`VOICE_ENABLED` が `1` で、下の設定と secret が揃い、`CommunicationPort`（Discord REST）があるときだけ動く。揃わないときは声を使わず、脳には「声を出せない」と伝える。使うプリセットは環境が `VOICE_REALIZATION` で選ぶ。プロファイルにない名前は警告を出して default（`yukari`）にする。

| 設定 | 種類 | 値 |
| --- | --- | --- |
| `VOICE_ENABLED` | text | dev・prod `1` / local `0` |
| `VOICE_REALIZATION` | text | 声のプロファイルのうち使う A.I.VOICE の実現方法の名前。dev `shizuku` / prod・local `yukari` |
| `OCHOKO_URL` | text | `https://ochoko.chanu.co` |
| `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET` | secret | ochoko を通る Cloudflare Access の Service Token |
| `AIVOICE_TOKEN` | secret | ochoko の Bearer token |

### 器官

- `src/ochoko.ts`: `SpeechPort`。`POST ${OCHOKO_URL}/mcp` に MCP の `tools/call` `synthesize` を JSON-RPC で送り、audio の base64 を WAV に戻して `duration_ms` を読む。`GET /healthz` の `engine` を可用性にする（`ready` は ready、`starting` は waking、それ以外は unavailable、応答がなければ unreachable）。Tunnel の 502 は unreachable。
- `src/voice-organs.ts`: 可用性は ochoko の `/healthz` で決める。

応答は Valibot で検証し、HTTP のエラーは DomainError にする（401・403・Access の redirect は `PermissionDenied`、429 は `RateLimited`、5xx・通信失敗・ツールのエラーは `ExternalServiceUnavailable`、それ以外は `ValidationFailed`）。

### 身体の状態

`src/do/voice.ts` の `VoiceBody` が、DO storage に最後の可用性を持つ。ターンごとに、古ければ取り直して身体の状態を決め、プロンプトに入れる。声が無効なら `unavailable` になる。

### 段取り

| 可用性 | 動き |
| --- | --- |
| ready | 合成して添付する |
| asleep | 待ちに入れる（ochoko の `/healthz` は返さないが、waking と同じに扱う） |
| waking | 待ちに入れる |
| unavailable / unreachable | 声を諦める |

- 待ちは返事の message id ごとに DO storage に持ち、期限を付ける。
- DO の alarm が可用性を取り直し、ready なら合成して添付する。期限を過ぎたら待ちを捨て、可用性を unavailable にして次のターンの脳に返す。待ちが残るかぎり次の alarm を入れる。
- 待ちは取り出せた側だけが処理するので、alarm が重なっても添付は 1 回になる。添付の失敗は再試行しない。合成の一時的な失敗は期限内で数回まで試す。

## VC

VC は yunomi-voice（`apps/voice`、呼び出し元 `voice`）が受け持つ。yunomi-voice が VC の出入りと聞いた発話を送って応答を受け取り、テキストの発言のターンでできた指示は下の「声の指示の WebSocket」で押し出す。合成と再生は yunomi-voice が担い、Worker は判断と指示だけを返す。relay（呼び出し元 `gateway`）は VC を扱わない。

### 状態

DO の SQLite の `voice_connection`（1 行: `voice_guild_id` / `voice_channel_id` / `voice_listening` / `voice_updated_at`）が、いま入っている VC と、そこで耳を開けているか（相手の声を受け取っているか）を持つ。同時に入れるのは 1 つ。`POST /v1/partners/:partnerId/discord/voice-connection`（body: `{ guild_id, channel_id | null, listening? }`、応答 `{ recorded: true }`）で yunomi-voice が実際に接続・切断したあと（と起動時に null で）報告したときだけ書き換わる。join の指示を返しただけでは変わらない。`listening` の省略と、`channel_id` が null の報告は「聞いていない」として覚える。プロンプトの「身体の状態」に、VC にいるか・この発言が VC のテキストチャットから来たか・VC で相手の声が聞こえるかを載せる。Admin API の status には出していない。

### VC の出入りの判断（`POST /v1/interfaces/discord/voice-events`）

`discord.voice_state.updated` を DO に渡し、LLM を呼ばずに決める。応答は `voice_join` / `voice_leave` / `ignore`。audit は発言ターンに紐づくので、この判断は audit に書かない。

- ついて行く（`voice_join`）: ユーザーが人で `to_channel_id` があり、いまどの VC にもいない（または入っている VC に人がいない）。かつ関係の段階が「親しい」以上（`EntityResolver.find` で引き、未解決の人は entity を作らず対象外）、在席が `sleeping` / `busy` / `do_not_disturb` でなく、身体の状態が `unavailable` でない。`asleep` なら GPU 機を起こす。
- 出る（`voice_leave`）: 入っている VC（payload の `partner_channel_id`、無ければ DO の状態）に人が 0 人になったとき。ついて行く条件を満たせば、無人になった VC から移る `voice_join` を優先する。
- それ以外は `ignore`。

### 発言への返事

脳の出力に `voice_channel`（`join` / `leave` / `stay`）がある。返事を送ったあと、DO は応答（Worker が送信済みなら `ack`、Gateway が送るなら `reply`）に `voice` を載せる。

- `join`: 発言者が VC にいて（`author_voice_channel_id`）、まだどの VC にもいない（または同じ VC にいる）ときだけ `voice.join`。満たさなければ黙って無視する。
- `leave`: VC に入っているとき `voice.leave`。
- VC のテキストチャットへの返事: 返事の送信に成功し、身体の状態が `unavailable` でなければ、`speak_aloud` に関わらず `voice.speak`（`channel_id` は VC、`text` は返事、`values` は WAV 添付と同じ `VOICE_REALIZATION` から作る値）を載せ、WAV は添付しない。`unavailable` ならテキストだけ。
- ほかのチャンネルは従来どおり（`speak_aloud` なら WAV を添付）。

### 聞いた発話（`discord.voice.utterance`）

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

### 声の指示の WebSocket（`GET /v1/partners/:partnerId/voice/socket`）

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
