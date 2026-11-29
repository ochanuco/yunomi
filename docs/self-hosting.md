# 自分の環境にデプロイする

フォークしたリポジトリを、自分の Cloudflare アカウント、Discord bot、Anthropic API key で動かす手順です。
このリポジトリの値（ホスト名、D1 id、Access の設定、公開鍵など）は作者の環境のものなので、すべて自分の値に差し替えます。

## 必要なもの

| もの | 用途 |
|---|---|
| Node 24、pnpm 10 | ビルドと実行（`mise.toml` で固定） |
| Cloudflare アカウントと、そのアカウントにあるゾーン | Worker、D1、R2、Access。`workers.dev` は無効にしてあるので、独自ドメインが要る |
| Cloudflare Zero Trust（Access） | Worker の認証。`/health` 以外のすべての経路で Access の JWT を検証する |
| Discord の bot | パートナーの体。relay と Worker が同じ bot を使う |
| Anthropic API key | 応答の生成 |
| [age](https://github.com/FiloSottile/age) の鍵ペア | Partner Snapshot の暗号化 |
| relay を常時動かせるホスト | Discord Gateway への常時接続（Docker か Node 24） |

音声（ochoko）はなくても動きます。手順では音声を無効にして進めます。

## 1. Cloudflare のリソースを作る

`cf` CLI は `apps/worker` の devDependencies に入っています。コマンドは `apps/worker` で実行します。
認証には環境変数 `CLOUDFLARE_API_TOKEN` を使います。Workers、D1、R2 を編集できる API token を作って設定してください。

```sh
pnpm install
cd apps/worker
export CLOUDFLARE_API_TOKEN=...
```

- D1 database を作り、UUID を控える
- R2 bucket を作る（`cf` は bucket を作らないので、ダッシュボードか Wrangler で作る）
- 記憶の索引の Vectorize index を作り、絞り込みに使う metadata の索引を足す。metadata の索引は、作る前に入れた vector には効かないので、Worker をデプロイする前に作る

```sh
pnpm exec wrangler d1 create yunomi
pnpm exec wrangler r2 bucket create yunomi-snapshots
pnpm exec wrangler vectorize create yunomi-memory --dimensions=1024 --metric=cosine
pnpm exec wrangler vectorize create-metadata-index yunomi-memory --propertyName=partner_id --type=string
pnpm exec wrangler vectorize create-metadata-index yunomi-memory --propertyName=kind --type=string
pnpm exec wrangler vectorize create-metadata-index yunomi-memory --propertyName=at --type=number
```

## 2. Snapshot の鍵を作る

Worker は夜間に Partner Snapshot を作り、age の公開鍵で暗号化して R2 に置きます。
Worker は秘密鍵を持ちません。秘密鍵は自分の手元で保管してください。

```sh
age-keygen -o yunomi-snapshot.key   # 出力される age1... が公開鍵
```

`scripts/deploy.sh` は公開鍵が `age1...` の形でないとデプロイを止めます。Snapshot を使わない場合も鍵は必要です。

## 3. Cloudflare Access を設定する

Worker は、`/health` 以外へのリクエストに `Cf-Access-Jwt-Assertion` を求めます（`src/auth/access.ts`）。

1. Zero Trust のチームドメインを確認する（`<team>.cloudflareaccess.com`）
2. Worker のホスト名に self-hosted の Access application を作り、AUD タグを控える
3. policy を設定する
   - 自分のメールアドレスを許可する（Admin Web 用）
   - Service Auth で、次の service token を許可する
   - `/health` を bypass する（`deploy.sh` が認証なしで確認する）
4. service token を作る
   - relay 用
   - `ykm`（CLI）用
   - Working 用（mizuya の Working が記憶を読み書きする。`docs/working-memory-api.md`）

JWT にメールアドレスがあれば `OWNER_EMAILS` と照合し、owner として扱います。
service token の JWT は `common_name`（service token の Client ID）を `ACCESS_CALLERS` で `gateway`・`ykm`・`working` のいずれかに引きます。

## 4. Discord bot を作る

Discord Developer Portal でアプリケーションと bot を作ります。

- Privileged Gateway Intents の Message Content を有効にする（relay は `Guilds`、`GuildMessages`、`MessageContent` を使う）
- サーバーに招待するときの権限: メッセージの送信、メッセージ履歴の閲覧、ファイルの添付
- Application ID（bot の user id）と bot token を控える

## 5. 設定を書き換える

### `apps/worker/resources.ts`

`development` と `production` のうち、使う mode の値を書き換えます。片方だけ使ってもかまいません。

| キー | 値 |
|---|---|
| `worker` | Worker 名 |
| `host` | Worker を置くホスト名（自分のゾーンのもの） |
| `d1Id` | 1 で作った D1 の UUID |
| `partnerDiscordUserId` | bot の Application ID |
| `akarinDiscordUserId` | 2 人目のパートナー（Akarin）の bot の Application ID。Akarin を動かさないなら `""` |
| `discordSendFromWorker` | `"1"` なら Worker が返事を送る（`DISCORD_BOT_TOKEN` が要る）。`"0"` なら relay が送る |
| `voiceEnabled` | 音声を使わないなら `"0"` |
| `mizuyaUrl` | 会話から仕事を渡す（`work_request`）mizuya の Worker の origin。使わないなら `""` |
| `snapshotBucket` | 1 で作った R2 bucket 名 |
| `memoryIndex` | 1 で作った Vectorize index 名 |
| `snapshotAgeRecipient` | 2 で作った公開鍵 |
| `accessAud` | 3 の AUD タグ |
| `accessCallers` | `{ "<relay 用 Client ID>": "gateway", "<ykm 用 Client ID>": "ykm", "<Working 用 Client ID>": "working" }`。Working を動かさないなら `working` は省く |

同じファイルの `instance` は mode によらない値です。

| キー | 値 |
|---|---|
| `accessTeamDomain` | 3 のチームドメイン |
| `githubDefaultRepo` | `github_read` が repo を省略されたときに読む repo |
| `chatsumiUrl` | `web_fetch` を使うときだけ |
| `ochokoUrl` | 音声を使うときだけ |

### デプロイ時の環境変数

個人に結びつく値は repo に書かず、デプロイのときに環境変数で渡します。`cloudflare.config.ts` が読み、var として Worker に反映します。

| 環境変数 | 値 |
|---|---|
| `OWNER_EMAILS` | 自分のメールアドレス（カンマ区切りで複数可）。必須 |

夜間バッチの cron は `17 19 * * *`（UTC、日本時間 4:17）です。

## 6. Worker をデプロイする

secret は環境変数で `scripts/deploy.sh` に渡します。設定されているものだけが Worker secret として反映されます。

| secret | 要否 |
|---|---|
| `ANTHROPIC_API_KEY` | 必須。ないと応答を生成できない |
| `DISCORD_BOT_TOKEN` | `discordSendFromWorker` が `"1"` のとき必須 |
| `AKARIN_DISCORD_BOT_TOKEN` | Akarin の bot の token。production mode では宣言しているので必須（deploy が検査する）。development では宣言せず、Akarin の返事は relay が送る |
| `AIVOICE_TOKEN`、`CF_ACCESS_CLIENT_ID`、`CF_ACCESS_CLIENT_SECRET` | 音声を使うときだけ |
| `LANGFUSE_PUBLIC_KEY`、`LANGFUSE_SECRET_KEY`、`LANGFUSE_ACCESS_CLIENT_ID`、`LANGFUSE_ACCESS_CLIENT_SECRET` | LLM の trace を Langfuse に送り、人格の Text Prompt（`persona/<partner_id>`、prod は label `production`、dev は `development`）を読む。development・production mode では宣言しているので必須（deploy が検査する）。API キーには trace の取り込みと `prompts:read` の権限が要る。読めなければ同梱の人格で話す。 prompt の版は、main へのマージ時に `sync-persona` workflow が作る（development の label を付ける。鍵は prompt を書ける別の API キーで、`.github/deploy/persona-sync.env.op` が読む）。送り先は `resources.ts` の `instance.langfuseUrl`。Langfuse の前に Cloudflare Access が無ければ、Access の 2 つには空でない任意の値を置く |
| `GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`、`GOOGLE_REFRESH_TOKEN`、`GOOGLE_CALENDAR_ID`、`GOOGLE_PLACES_API_KEY`、`GITHUB_TOKEN`、`CHATSUMI_ACCESS_CLIENT_ID`、`CHATSUMI_ACCESS_CLIENT_SECRET`、`LIFELOG_ACCESS_CLIENT_ID`、`LIFELOG_ACCESS_CLIENT_SECRET`、`MIZUYA_ACCESS_CLIENT_ID`、`MIZUYA_ACCESS_CLIENT_SECRET`、`HOME_ASSISTANT_TOKEN`、`HOME_ASSISTANT_URL`、`HOME_ENTITY_IDS`、`OWNER_DISCORD_USER_ID` | 道具（Google カレンダー、Google Places、GitHub、chatsumi、lifelog、mizuya、Home Assistant）。production mode では宣言しているので必須（deploy が検査する）。development では宣言も設定もしない |

```sh
cd apps/worker
export CLOUDFLARE_API_TOKEN=... ANTHROPIC_API_KEY=... DISCORD_BOT_TOKEN=...
scripts/deploy.sh production
```

`deploy.sh` は次の順に実行します。

1. `CLOUDFLARE_API_TOKEN` と、`resources.ts` のホスト名・D1 id・公開鍵を確かめる。足りないものがあれば、すべてを直し方と一緒に示して止まる。secret が未設定のときは警告だけを出す
2. 未適用の D1 migration を適用する。`production` では適用前の Time Travel bookmark を取り、適用後に行が減ったテーブルがあれば止まる
3. Admin Web をビルドして Worker に埋め込み、`cf deploy` する
4. `https://<host>/health` が応答するまで確かめる

止まったときは、Job Summary に出た復元コマンド（`cf d1 time-travel restore <D1 の UUID> --bookmark <bookmark> --force`）で D1 を戻し、Worker を前のコミットにロールバックします。

## 7. relay を動かす

relay は Discord のメッセージを Worker に中継します。環境変数で設定します。

| 変数 | 値 |
|---|---|
| `DISCORD_TOKEN` | bot token |
| `YUNOMI_URL` | `https://<host>` |
| `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET` | relay 用 service token（2 つともそろえる） |
| `LOG_LEVEL` | 任意 |

ソースから動かす場合:

```sh
pnpm --filter @yunomi/relay start
```

Docker で動かす場合は、イメージを自分でビルドします。`apps/relay/compose.example.yaml` を元に compose を書き、`.env` で変数を渡します。

```sh
docker build -f apps/relay/Dockerfile -t yunomi-relay .   # リポジトリルートで実行
```

bot をメンションして、返事が来れば動いています。

Working（仕事カテゴリの依頼を Claude CLI で作業する）も動かす場合は、[ochanuco/mizuya](https://github.com/ochanuco/mizuya) の `apps/working/README.md` の「配備」に従います。Working は自分の bot で仕事カテゴリを受け持つので、relay には `WORK_CATEGORY_IDS` を足し、仕事カテゴリの発言を Talking に送らないようにします。

## 8. `ykm` と Admin Web

- Admin Web は `https://<host>/admin/` で開けます。Access で自分のメールアドレスでログインします
- `ykm` の接続先は `YKM_PROD_URL`（dev は `YKM_DEV_URL`）か `--url` で指定します
- 認証は `YKM_ACCESS_CLIENT_ID` / `YKM_ACCESS_CLIENT_SECRET` に `ykm` 用 service token を渡します

```sh
YKM_PROD_URL=https://<host> pnpm --filter @yunomi/cli ykm status --env prod
```

## ローカルで動かす

Access も Discord もなしで、Worker だけをローカルで動かせます。

```sh
pnpm --filter @yunomi/worker db:migrate:local
pnpm --filter @yunomi/worker dev
```

`local` mode では Access の代わりに `x-yunomi-dev-caller` ヘッダーで呼び出し元を名乗れます。relay は `YUNOMI_DEV_CALLER=1` と `YUNOMI_URL=http://localhost:<port>` でつなぎます。

## 作者の環境に依存しているもの

次のものは作者の環境に合わせてあるので、フォークでは削除するか、自分の環境に合わせて書き換えます。

- `.github/workflows/deploy*.yml`、`eval-nightly.yml`: 作者の 1Password と共有 workflow を使う
- `.github/deploy/*.env.op`、`apps/relay/*.env.op`: 作者の 1Password の参照
- `.github/workflows/relay-image.yml`: 作者の GHCR にイメージを公開する

## キャラクターを変える

パートナーは `partners/yukarin` に固定されています（Worker の `src/index.ts` と relay の `src/main.ts`）。
別のキャラクターにするには、`partners/yukarin` の人格本文とプロファイルを書き換えて `pnpm --filter @yunomi/partner-yukarin gen` を実行するのが最も手軽です。
ゆかりの人格を使う場合は、`partners/yukarin/README.md` の注意書きを確認してください。
