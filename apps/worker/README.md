# @yunomi/worker

## 構成

- 設定は `cloudflare.config.ts` のみ。`cf` CLI が読む。`--mode production` で本番（Worker `yunomi`、`yunomi.chanu.co`）、省略または `development` で開発（`yunomi-dev`、`yunomi-dev.chanu.co`）、`--mode local` でローカル専用（`yunomi-local`、ドメインなし）に切り替わる。local は deploy しない。workers.dev と preview URL は無効。
- `cf dev` / `cf build` の委譲先は `wrangler`（この package の devDependency）。Vite は使わない。
- `ANTHROPIC_API_KEY` は `bindings.secret()` で宣言のみ。ローカルは `.dev.vars` に書く（未設定でも `/health` は動く）。
- `/health` は認証を要求しない（Cloudflare Access 側で bypass）。それ以外は `src/auth/access.ts` が `Cf-Access-Jwt-Assertion`（RS256）を `ACCESS_TEAM_DOMAIN` の JWKS・`ACCESS_AUD`・issuer で検証する。`email` が `OWNER_EMAILS` にあれば owner、service token は `common_name` を `ACCESS_CALLERS` で `gateway` / `voice` / `ykm` / `working` に引く。`POST /v1/interfaces/discord/events` の発言（`discord.message.created`）と `POST /v1/partners/:partnerId/discord/sent` は `gateway` のみ。VC の口（`POST /v1/interfaces/discord/events` の発話 `discord.voice.utterance`、`POST /v1/interfaces/discord/voice-events`、`POST /v1/partners/:partnerId/discord/voice-connection`）と `GET /v1/partners/:partnerId/voice/socket` は `voice` のみ。記憶の口 `/v1/partners/:partnerId/working/memory` と出来事の口 `POST /v1/partners/:partnerId/working/events` は `working` のみ。
- ローカル開発の迂回: `ALLOW_DEV_CALLER=1` のとき、ヘッダ `x-yunomi-dev-caller: gateway|voice|ykm|working` でその呼び出し元として扱う。`ALLOW_DEV_CALLER` は `--mode local` だけが `"1"` にし、development / production は `"0"`。`pnpm --filter @yunomi/worker dev` は `cf dev --mode local`。`cf dev` はカスタムドメインがあると request.url を書き換えるため、host では判定しない。
- Worker 名・ホスト・D1 database id は `resources.ts` に集約し、`cloudflare.config.ts` と `scripts/deploy.sh` が読む。local の D1 database id には、`cf` が全ゼロ UUID を拒否するため `00000000-0000-4000-8000-000000000000` を置いている。

## 型

`pnpm typecheck` は `cf workers types`（`.cloudflare/types/index.d.ts` を生成、ネットワーク不要）の後に `tsc`。`cloudflare.config.ts` の `Env` とworkerd のランタイム型が入るため `@cloudflare/workers-types` は不要。`cloudflare.config.ts` は worker を名前で参照する DO binding の型を推論できないので、`src/index.ts` で `DurableObjectNamespace<PartnerDO>` に絞っている。

## テスト

`vitest.config.ts` が `cloudflare.config.ts` を `@cloudflare/config` の `loadAndParseConfig` + `convertToWranglerConfig` で読み、`.wrangler/test/wrangler.json` を生成して `@cloudflare/vitest-plugin` に渡す（Wrangler 設定の手書きは無い）。plugin が必要とする DO の `migrations` を足し、secret / routes は落としている。D1 migration は `test/apply-migrations.ts` で適用する。`@cloudflare/config` は公式に unstable なので、破れたら miniflare binding のインライン指定に切り替える。

## D1 migration

`pnpm db:generate`（drizzle-kit、`migrations/NNNN_name.sql` のフラット配置は `cf d1 migrations apply` の既定 pattern `*.sql` と一致）。`pnpm db:migrate:local` は `cf dev` が使う `.wrangler/state` へ migration を適用する（`cf d1 migrations apply --local` は別の state を見るため使わない）。初回の `pnpm dev` の前に一度実行する。

## 動きの詳細

Worker の動きは `docs/` に話題ごとに分けてある。

| 文書 | 内容 |
| --- | --- |
| [docs/conversation.md](docs/conversation.md) | Partner DO、入口の判定、もうひとりのパートナー、返事の送信と送信の報告 |
| [docs/voice.md](docs/voice.md) | 声の添付、VC の出入り、聞いた発話、声の指示の WebSocket |
| [docs/langfuse.md](docs/langfuse.md) | LLM の trace（Langfuse）と、その設定 |
| [docs/state-and-memory.md](docs/state-and-memory.md) | State / Relationship、Memory、記憶の索引と連想、Open Loop、Interest / Opinion |
| [docs/working.md](docs/working.md) | Working の記憶の口と出来事の口、目標、見張り、仕事の依頼 |
| [docs/tools.md](docs/tools.md) | 道具とその secret、添付ファイルの読み取り、LLM スキーマの事前確認 |
| [docs/audit-and-admin.md](docs/audit-and-admin.md) | Audit と日次 KPI、会話ログの保持と削除、Admin API |
| [docs/snapshot.md](docs/snapshot.md) | Partner Snapshot の中身、保存、作成と削除、API |

## Admin Web の配信

`/admin/` 配下は `apps/admin` のビルド成果物を返す。`cloudflare.config.ts` の `assets` が配信ディレクトリを指定できないため、`scripts/embed-admin.ts` が `../admin/dist` を `src/generated/admin-assets.ts`（git 管理外）に埋め込み、`src/admin/static.ts` が返す。`typecheck` / `test` は未ビルドなら空で生成し、`build` は `dist` が無いと失敗する。詳細は `apps/admin/README.md`。

## デプロイ（dev）

`.github/workflows/deploy-dev.yml` が main への push と手動実行で dev に反映する。`pnpm turbo typecheck test` の後、`op run --env-file=.github/deploy/dev.env.op -- scripts/deploy.sh development` を実行する。

`scripts/deploy.sh <development|production>` の流れ:

1. `resources.ts` から D1 id と `snapshotAgeRecipient` を読む。D1 id がプレースホルダのままか、recipient が age の公開鍵の形式でなければ失敗する。
2. `cf d1 migrations apply <id> --dir migrations`（remote）。production では前後を `scripts/d1-guard.mjs` が見張る: 未適用の migration があれば適用前の Time Travel bookmark と復元コマンドを Job Summary に出し、適用後に行が減ったテーブルがあれば Worker を出さずに止める。行を消す migration は `-- deploy: allow-row-loss <table>` を本文に書く
3. `cf deploy --mode <mode>`。`ANTHROPIC_API_KEY` が環境にあれば `--secrets-file`（権限 600 の一時 `.env`、終了時に削除）で渡す。`cf workers secrets update` は `--text` しか持たず値が argv に載るため使わない。
4. `https://<host>/health` が応答するまで確かめる。

#### 事前に人手で用意するもの

- GitHub Environment `dev` と、その secret `OP_SA_DEPLOY`（vault `gh-deploy` を読む 1Password Service Account の token）
- 1Password vault `gh-deploy` の item `cloudflare-workers`（Cloudflare API token）と `yunomi-dev-worker`。`OWNER_EMAILS` は prod の `yunomi-worker` から読む。参照は `.github/deploy/dev.env.op`
- dev の D1 を作り、`resources.ts` の `development.d1Id` を実 UUID にする
- R2 bucket `yunomi-dev-snapshots` を作る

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
