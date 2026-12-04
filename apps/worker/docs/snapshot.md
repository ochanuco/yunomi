# Partner Snapshot

Yukarin の長期記憶と現在値の時点コピー。日次バックアップと、prod から dev への seed に使う。実データなので、リポジトリには Snapshot・テスト鍵以外の鍵・seed を置かない（`*.age` と `/snapshots/` は `.gitignore`）。

## 中身

JSON（`schema_version` 6、`@yunomi/admin-contract` の `SnapshotSchema`）。`snapshot_id`（UUID v7）/ `partner_id` / `env` / `created_at` に加えて次を持つ。行は `partner_id` を持たない。

- `d1`: `entities` / `external_identities` / `facts` / `memory_candidates` / `open_loops` / `interest_states` / `opinion_states` / `work_notes` / `watches`。`entities` と `external_identities` は partner を持たないので全行
- `do`: `state`（`partner_state`）と `relationships`（日次累積の `acc_*` を含む全列）

含めない: `audit_events`・`audit_daily_kpis`・履歴（`state_transitions` / `relationship_events` / `interest_changes` / `opinion_changes`）、DO の `recent_messages`（会話本文）・`processed_events`・`channel_state`・`entity_cache`・`llm_health`、secret。D1 の対象列は `src/snapshot.ts` の `D1_SNAPSHOT_TABLES` で、テストが実スキーマとの一致を確かめる。

## 保存

JSON → gzip（`CompressionStream`）→ age（`age-encryption`、公開鍵方式）。Worker は recipient だけを持ち、復号できない。R2 の binding は `SNAPSHOTS`、キーは `snapshots/<partner_id>/<snapshot_id>.json.gz.age`、`customMetadata` に `schema_version` / `created_at` / `env`。bucket は `resources.ts` の mode ごとの値（development は `yunomi-dev-snapshots`、production は `yunomi-snapshots`、local は `yunomi-local-snapshots`）で、事前に作る。

recipient は `SNAPSHOT_AGE_RECIPIENT`（`resources.ts` の `snapshotAgeRecipient`、公開鍵なので commit する）。秘密鍵は 1Password（`op://Personal/yunomi-dev-snapshot/age_snapshot_key`、`op://Personal/yunomi-snapshot/age_snapshot_key`）にあり、リポジトリにも Worker にも置かない。local mode はテスト用の鍵ペアで、identity は `test/snapshot-keys.ts`。

`scripts/deploy.sh` は recipient が `AGE_RECIPIENT_PATTERN`（`age1` + bech32 の 58 文字）に合わなければ失敗する。プレースホルダや秘密鍵の取り違えがここで止まる。パターンと各 mode の値の整合は `test/snapshot.test.ts` が確かめる。

## 作成と削除

毎日 04:17 JST の `scheduled` が、KPI 集計・audit 削除より前に Snapshot を作り、`SNAPSHOT_RETENTION_DAYS`（30）より古いものを `customMetadata.created_at` で削除する。作成・削除の失敗は `console.error` に残すだけで、KPI 集計と audit 削除は続ける。手動作成は `POST /admin/api/partners/:partnerId/snapshots`。

## API

owner と `ykm` だけが使える（`gateway` は 403、JWT なしや不正は 401）。

- `GET .../snapshots`: `{ items: [{ id, created_at, size, schema_version, env }] }`（新しい順）
- `POST .../snapshots`: 作成して 201 と同じ形の 1 件を返す
- `GET .../snapshots/:snapshotId`: 暗号化済みの blob（`application/octet-stream`）をそのまま返す。無ければ 404
- `POST .../snapshots/restore`: body は復号済みの Snapshot JSON。`YUNOMI_ENV=production` では 403 `restore_disabled_in_production`。検証に失敗すれば 400、`partner_id` の不一致や DB の失敗は 422。成功すると `{ snapshot_id, source_env, counts }`

restore は対象 partner の `facts` / `memory_candidates` / `open_loops` / `interest_states` / `opinion_states` / `work_notes` / `watches` を削除して Snapshot の行で入れ直し（`D1Database.batch`、失敗すれば全体を戻す）、DO の `partner_state` / `relationships` を transaction で置き換える（`entity_cache` は捨てる）。`entities` と `external_identities` は履歴テーブルから参照されるため、消さずに upsert する。D1 と DO をまたぐ atomic はなく、D1 を先に書く。途中で止まったら同じ Snapshot でもう一度 restore する。`schema_version` 1 から 5 の Snapshot も受け付ける。v1 は `work_notes` を持たないので、その restore では `work_notes` を消さずに残す。v2 の `work_notes` は目標の列（`status` / `closed_at`）を持たないので、null で入れる。v3 は `watches` を持たないので、その restore では `watches` を消さずに残す。v5 までの `facts` と `work_notes` は想起の記録（`recall_count` / `last_recalled_at`）を持たないので、0 と null で入れる。audit・KPI・履歴と `recent_messages` は触らない。restore は Discord や外部サービスを呼ばない。

## seed の運用

dev が外部へ作用しないことは、既存の dev / prod 分離（別 bot・別 Worker・別 Access）で担保する。手順は [apps/cli/README.md](../../cli/README.md) にある。
