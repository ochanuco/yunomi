# 道具

## Google カレンダーと外部の道具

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

## 添付ファイルの読み取り

Gateway が送る添付のメタデータ（名前・種類・大きさ）は、新着メッセージの後ろに `- 添付1: haircut.jpg（image/jpeg、1.2MB）` の形でプロンプトに出る。中身は自動では開かず、発言者が読む・見るよう明示したときだけ道具 `read_attachment`（category `attachment_read`、`auto`）で読む。入力は `message`（`current` = 新着メッセージ、`reply` = 返信先）と `index`（1 始まり）。

- `DISCORD_BOT_TOKEN` があれば `defaultCapabilities` が登録する。`packages/capabilities` の `createDiscordAttachmentAdapter` が、呼び出しのたびに `GET /channels/{channel}/messages/{id}` でメッセージを取り直し（CDN の URL は署名つきで期限が切れる）、得た URL から取得する。bot には対象チャンネルの View Channel と Read Message History が要る。
- 読めるのは画像（jpeg・png・gif・webp。上限 5MB）とテキスト（UTF-8。上限 200KB、返すのは先頭 20,000 文字まで）。`content_type` と拡張子の両方で種別を決め、画像は先頭バイトでも確かめる。PDF などは `unsupported_type`、上限超過は `too_large`、メッセージや番号がなければ `not_found` を結果として返し、モデルが相手に説明する。Discord や CDN への通信の失敗は `ExternalServiceUnavailable`。
- 画像は結果の JSON に入れず、`tool_result` の content に `image` ブロックとして載せる。
- 添付の中身は保存しない。Audit には道具を使った事実とファイル名・種類・大きさだけが残る。

## LLM スキーマの事前確認

道具の入力スキーマは `output_config.format`（ターン出力の JSON schema）と合算されて文法にコンパイルされ、大きすぎると Anthropic が 400 `The compiled grammar is too large` を返す。そのため道具は strict なしで送り、入力は gate が Valibot で再検証する。モックでは検出できないので、道具やターン出力のスキーマを足す・変えるときは、マージ前に本番と同じ形のリクエストを実 API に送って確かめる。

```sh
ANTHROPIC_API_KEY=... pnpm --filter @yunomi/worker check:llm-schema
```

`scripts/check-llm-schema.ts` が、本番が登録しうる全道具（`defaultCapabilities` の env には依存しない）と `turnOutput` を、Sonnet（server-side fallback の beta つき）と Haiku の両方に送る。400 のときは API のエラー本文を出して終了コード 1 で終わる。API キーが要るので CI や `turbo test` には入れていない。
