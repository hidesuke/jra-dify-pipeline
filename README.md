# jra-dify-pipeline

JRA の開催日ごとに公式レースページ URL を組み立て、Cloudflare Queues 経由で [Dify](https://dify.ai/) ワークフローを起動する Cloudflare Worker です。Dify へ同時に投げるレース数は既定 3 で、デプロイなしに変えられます。

予測ロジック自体はこのリポジトリにはありません。出馬表の取得や予想は `DIFY_API_URL` 先のワークフロー側で行います。

金・土 16:45 JST の定期起動は、2026-12-28 に止めてあります（一次予想を Grok 版へ切り替えたため）。戻すときは `wrangler.jsonc` の `crons` に元の 2 行（`45 7 * * FRI` と `45 7 * * SAT`）を戻してデプロイします。手動の `POST /run` は引き続き使えます。

本番 URL: `https://jra-dify-pipeline.hdsk.workers.dev`

## 仕組み

```
Cron（金・土 16:45 JST） ─┐
GET|POST /run（認証必須） ─┴─→ KV の seed で URL 生成 → 各場1R検証 → jra-race-queue → Dify（同時 N 件、既定 3）
GET|POST /kick（フォーム）─┘                         └─ エラーページならメール（/seed リンク）＋その場をスキップ
GET|POST|PUT /concurrency（認証必須） → KV の N を読む／書く（次のバッチから。デプロイ不要）
POST /notify/test（認証必須） → 受け口へテスト通知を 1 件送る（レースは動かさない。既定は race_failed。?type=dify_error で途中エラー）
GET|HEAD /stats/jockey-trainer（認証必須。読み取り専用トークン可） → KV の騎手・調教師成績 JSON
POST /stats/jockey-trainer（フル権限のみ） → 同じキーへ保存

GET /            → 馬柱 URL の一覧のみ（キュー投入も予想もしない）
GET /kick        → 今週の開催から日付・場・レースを選んで投入する画面（Access 必須・スマホ向け）
GET /baba/latest → 最新の馬場状態のみ（認証なし・AI / HTTP ツール向け）
GET /verify      → 各場 1R の URL 検証のみ（認証必須・投入なし）
GET /seed        → 失敗した場の正しい 1R URL を入れて、その場の seed だけ更新し、Queue へ再投入（Access 必須）
```

| ハンドラ | 役割 |
| --- | --- |
| `scheduled` | Cloudflare Cron（金・土 16:45 JST）が呼ぶ。HTTP ではない。JST 翌日の開催を Queue へ投入する |
| `GET /` | 馬柱 URL の一覧。Queue にも Dify にも載せない。本文は `text/plain` で URL のみ（1 行 1 URL） |
| `GET /kick` または `POST /kick` | スマホ向けの予想キック画面。今週（月曜〜日曜＋週明け月曜の祝日開催）の日付・場・レースをセレクトで選んで投入する。場とレース番号は未指定ならその日の全候補。認証は `/run` と同じ。画面から馬場状態・シード補正へも移れる |
| `GET /run` または `POST /run` | 同じ開催を Queue へ投入する。投入前に各場 1R の URL を検証する。ブラウザは Cloudflare Access、CLI は `Authorization: Bearer <PREDICT_SECRET>`。ブラウザでクエリ無しの `GET /run` は `/kick` と同じフォーム。CLI や `?date=` 付き、`POST` は投入。本文は `text/plain`（ブラウザは HTML）で `Enqueued N races for YYYY-MM-DD` のあと `場コード:レース番号R URL` |
| `GET /verify` または `POST /verify` | 各場 1R だけを検証する（Queue に載せない）。認証は `/run` と同じ。`?notify=1` で失敗時にメールも送る |
| `GET /seed` または `POST /seed` | 1R がパラメータエラーだった場の正しい URL を入力する。認証は `/run` と同じ（Cloudflare Access または `PREDICT_SECRET`）。成功するとその URL の場・年・回の seed だけを KV に保存し、失敗していた場を各場の seed で再生成して Queue へ再投入する |
| `GET /baba/latest` | 各場の**最新計測だけ**を JSON で返す。認証なし。Dify の HTTP リクエストツールなど AI から読む用。履歴やパース生データは含まない |
| `GET /baba` | 馬場データの確認用ダンプ（全計測）。認証なし。キュー投入なし |
| `GET /robots.txt` | クローラ向けに `Disallow: /`（主要 AI ボット UA も明示）。索引・学習クローラ向けの最低限対策 |
| `GET /concurrency` または `POST /concurrency`・`PUT /concurrency` | Dify へ同時に投げるレース数 N を読む／書く。認証は `/run` と同じ。未設定なら 3。1〜10 の整数。保存先は KV。次の Queue バッチから反映され、デプロイは不要 |
| `POST /notify/test` | 受け口へテストを 1 件送る。認証は `/run` と同じ。既定は `race_failed`。`?type=dify_error` で途中エラーのテスト。`test: true` が付く。レースもメールも動かさない |
| `GET /stats/jockey-trainer` または `HEAD` | 騎手・調教師の直近成績 JSON。認証必須。フル権限に加え、読み取り専用 Service Token も通す。未登録は `404` |
| `POST /stats/jockey-trainer` | 成績 JSON を KV に保存する。フル権限のみ。読み取り専用トークンは `403` |
| `queue` | Queue consumer。バッチの先頭 N 件だけ Dify へ並列に streaming POST する。余りは試行回数を増やさずにキューへ戻す。`workflow_finished`(succeeded) で成功。タイムアウト／切断は ack（リトライなし）。他エラーは最大 3 回リトライし、尽きると Webhook（未設定ならメール）。途中ノードの異常は `dify_error`。課金切れはその試行で最終失敗にし、同じ開催日の同種の通知は最初の 1 件 |

公開応答には `X-Robots-Tag: noindex, nofollow, noarchive` を付けます。HTML には同内容の `<meta name="robots">` もあります。`/baba/latest` など **意図した API 呼び出しは塞ぎません**（robots を無視しない正規クローラ向け）。

`GET /`・`/run`・`/verify` のクエリは同じです。`/kick` のフォームも同じ項目を POST します。`date=YYYY-MM-DD`（省略時は JST の今日）、`venue=06`（場コード 2 桁）、`race=1`（1〜12）。

成功時の本文例:

`GET /?date=2026-09-12&venue=06&race=1`

```
https://jra.jp/JRADB/accessD.html?CNAME=pw01dde0106202604030120260912/4B
```

`GET /run?date=2026-09-12&venue=06&race=1`（認証後）

```
Enqueued 1 races for 2026-09-12
06:1R https://jra.jp/JRADB/accessD.html?CNAME=pw01dde0106202604030120260912/4B
```

開催カレンダーは `src/schedules/` に年ごとのファイル（例: `2026.ts`）として置きます。新しい年は同ディレクトリに `YYYY.ts` を追加し、`src/schedules/index.ts` に登録します。表にない日付は投入できません。

データの出典は JRA の年度開催日割 PDF（[2026年](https://www.jra.go.jp/keiba/program/2026/pdf/nittei.pdf)、変更版 2026.9.6、[2027年](https://www.jra.go.jp/keiba/program/2027/pdf/nittei.pdf)）です。2026 年は全年 110 開催日（札幌〜小倉。うち 2026-09-22 は 09-21 中山の代替）、2027 年は全年 112 開催日・298 場日（回 36。巻末の回/日集計と一致）を収録しています。回次・日次が 1 つでもずれるとレース URL のチェックサムが崩れるため、更新時は PDF 巻末の「回 / 日」集計表と件数が一致するか確認してください。

Cron は金・土 16:45 JST です。式は UTC の `45 7 * * FRI` と `45 7 * * SAT` です。発火すると JST の翌日分を Queue へ投入します。Cloudflare の曜日番号は Unix と違い **1=日曜 … 7=土曜** なので、数字の `5`/`6` は木・金になります。曜日は `FRI` / `SAT` で指定してください。月曜開催（例: 2026-09-21 敬老の日・阪神のみ、10-12 スポーツの日、11-23 勤労感謝の日、11-30。2027 年は 1/4、1/11、3/8、3/22、9/20、10/11、11/1、11/29）や火曜開催（2026-09-22 中山の代替、2027-01-05、2027-12-28）は自動では流れないので、`/kick` か認証付きの `/run` を使ってください。2026-12-28 は開催なしです。2027-12-28 は中山・阪神があります。

止めるときは `wrangler.jsonc` の `crons` を `[]` にして `npm run deploy` します。`crons` キーを消すだけだと、既存のトリガーが残ります。いまは 2026-12-28 から止めてあり、`triggers.crons` は空配列です。戻すときは上の元の 2 行を `crons` に戻してデプロイします。手動の `POST /run` は引き続き使えます。

## 前提

- [Cloudflare アカウント](https://dash.cloudflare.com/sign-up)
- Node.js 18 以降（Wrangler 実行用）
- Dify の Workflow API（URL と API キー）
- Cloudflare Queues を使えること（[ダッシュボード](https://dash.cloudflare.com/) で Queues を有効化。Free プランは 1 日 10,000 operations まで。詳細は [Queues の料金](https://developers.cloudflare.com/queues/platform/pricing/)）

依存関係のインストール:

```bash
npm install
```

よく使うコマンド:

| npm script | 内容 |
| --- | --- |
| `npm run dev` | ローカル開発（`wrangler dev`） |
| `npm run deploy` | 手元から Cloudflare へデプロイ（普段は `main` へのマージで自動） |
| `npm run tail` | 本番ログを購読 |
| `npm test` | 1R 検証、シード逆算、scheduled の翌日投入、Dify 同時実行数、Access 認証、騎手・調教師成績、Webhook 通知などのローカルテスト |
| `npm run cf-typegen` | Worker の型定義を生成 |

その他の Wrangler サブコマンド（login / queues / secret など）は `npx wrangler` で実行します。

## 環境変数

| 名前 | 必須 | 説明 |
| --- | --- | --- |
| `DIFY_API_KEY` | はい | Dify API キー（`Authorization: Bearer`） |
| `DIFY_API_URL` | はい | Workflow 実行エンドポイント。`https://api.dify.ai/v1/workflows/run` |
| `PREFIX_CODE` | いいえ | JRA CNAME の接頭辞。未設定時は `pw01dde01` |
| `PUBLIC_BASE_URL` | いいえ | 失敗メールに載せる Worker の origin。既定は `https://jra-dify-pipeline.hdsk.workers.dev` |
| `CF_ACCESS_TEAM_DOMAIN` | `/run`・`/kick`・`/seed`・`/concurrency`・`/stats/jockey-trainer` 用 | Zero Trust のチーム URL。例: `https://<team>.cloudflareaccess.com` |
| `CF_ACCESS_AUD` | 同上 | Access アプリケーションの Audience（AUD）タグ。パスごとにアプリが分かれる場合はカンマ区切り |
| `CF_ACCESS_ALLOWED_EMAIL` | いいえ | 許可するメール。未設定なら Access を通ったユーザーなら可。通知先のフォールバックにも使う |
| `CF_ACCESS_ALLOWED_SERVICE_TOKENS` | いいえ | フル権限の Service Token 名（JWT の `common_name`）。カンマ区切り。未設定または空なら `grok-bot-api` だけ。値を書くとその一覧に置き換わる。Vars でも Secret でもよい |
| `CF_ACCESS_ALLOWED_CLIENT_IDS` | いいえ | フル権限の Service Token の Client ID（`common_name` または `CF-Access-Client-Id`）。カンマ区切り。未設定または空なら Client ID では通さない。Vars でも Secret でもよい。**Client Secret は入れない** |
| `CF_ACCESS_STATS_READ_SERVICE_TOKENS` | いいえ | `GET`/`HEAD /stats/jockey-trainer` だけの読み取り専用 Service Token 名。カンマ区切り。未設定または空なら誰も読み取り専用では通さない（`grok-bot-api` にはフォールバックしない）。ここに書いた名前をフル権限のリストにも入れると、そのトークンはフル権限になる |
| `CF_ACCESS_STATS_READ_CLIENT_IDS` | いいえ | 読み取り専用 Service Token の Client ID。カンマ区切り。未設定または空なら Client ID では通さない。**Client Secret は入れない** |
| `PREDICT_SECRET` | `/run`・`/kick`・`/seed`・`/concurrency`・`POST /stats/jockey-trainer` 用（代替） | 自分で決めた共有秘密。Cloudflare からは発行されない。CLI では `Authorization: Bearer` に付ける |
| `NOTIFY_EMAIL` | 通知用 | 馬柱 URL エラーと、Webhook 未設定時のレース最終失敗の宛先。**Email Routing で Verify 済みの Destination address**。`wrangler.jsonc` の `vars` に定義（ダッシュボードと同期） |
| `NOTIFY_FROM` | いいえ | 送信元。`koumeinowana.info` 上のアドレス。`wrangler.jsonc` の vars 既定は `noreply@koumeinowana.info` |
| `NOTIFY_WEBHOOK_URL` | 任意の Secret | レース最終失敗、途中ノードの `dify_error`、一括投入完了の POST 先。未設定または空白なら Webhook は送らない。`dify_error` はメールに戻さない。`wrangler.jsonc` には書かない |
| `NOTIFY_WEBHOOK_KEY` | 任意の Secret | 上の URL へ付けるキーの**値だけ**。Worker が `Authorization: Bearer` を付ける。空なら認証ヘッダーは付けない |
| `NOTIFY_WEBHOOK_KEY_HEADER` | いいえ（平文） | キーを載せるヘッダー名。未設定または空白なら `Authorization`。`Authorization` 以外の名前のときは `Bearer` を付けず値をそのまま入れる。`Content-Type` と `Content-Length` は使わない |
| `NOTIFY_DIFY_ERROR_MODE` | いいえ（平文） | `dify_error` をいつ送るか。`all`（既定。再試行の途中でもノードエラーがあれば送る）/ `final_only`（その試行でリトライが終わるときだけ）/ `off`（送らない）。`wrangler.jsonc` の `vars` に `all`。`race_failed` と課金切れの再試行停止は絞らない |

`/run`・`/kick`・`/verify`・`/seed`・`/concurrency`・`/notify/test`・`/stats/jockey-trainer` は `CF_ACCESS_TEAM_DOMAIN` と `CF_ACCESS_AUD`、または `PREDICT_SECRET` の少なくとも一方が無いと `503` です。インデックス `/` と `/baba`・`/baba/latest` は認証しません。読み取り専用トークン（`CF_ACCESS_STATS_READ_*`）が通るのは `GET`/`HEAD /stats/jockey-trainer` だけです。

Service Token（トークン名の既定は `grok-bot-api`）の JWT には email がありません。Worker は署名・AUD・有効期限・issuer を検証したあと、`common_name`（トークン名、または Client ID）か `sub` が許可リストと一致するときだけ通します。未許可の `common_name` は `401` です。呼び出し側が Access に出すのは `CF-Access-Client-Id` と `CF-Access-Client-Secret` で、Worker が見る JWT は Access が付ける `Cf-Access-Jwt-Assertion` です。Client Secret はこのリポジトリにも Worker の変数にも書きません。

チェックサムの加算定数（seed）は Workers KV（バインディング `CHECKSUM_SEED`）に保持します。同じ名前空間のキー `dify_concurrency` に、Dify へ同時投入するレース数 N も置きます（未設定なら 3。変更は `/concurrency`）。騎手・調教師の成績は同じ名前空間の `stats:jockey_trainer:v1` です（`checksum_seed:` では始まらないので、場ごとの seed 一覧には出ません）。チェックサム seed の未設定時の初期値は `0x4B`（2026 年の定数）です。`formulaVersion` が 2 でない古いレコードは、共通キーでも場ごとのキーでも無視します。場・年・回次の上書き `checksum_seed:{場コード}:{年}:{回次}`（例: `checksum_seed:04:2026:04`）がある開催だけ、共通キーの代わりにその値を使います。上書きが無い間の URL は、共通キーだけのときと同じです。`/seed` は共通キーを上書きしません。名前空間の表示名が違っていても、`wrangler.jsonc` の `binding` が `CHECKSUM_SEED` なら Worker から使えます。

メール送信は Cloudflare Email Service の `send_email` バインディング（`EMAIL`）を使います。Resend 等の外部 API キーは不要です。検証済み Destination 宛てのみ（自分宛通知）なので Workers Free でも利用できます。レースの最終失敗は、`NOTIFY_WEBHOOK_URL` があるときはメールを出さず Webhook だけです。馬柱 URL の検証失敗は、seed 補正のリンクを載せるため、これまでどおりメールです。

## Dify に渡すパラメータ

`GET /v1/parameters` で確認したアプリの入力は次の 2 つです。Worker の `inputs` キーはこれに合わせています。

| 変数名 | Dify のラベル | 必須 | Worker が入れる値 |
| --- | --- | --- | --- |
| `url` | 馬柱URL | はい | JRA 公式のレースページ URL |
| `remarks` | 備考 | いいえ | `2026-09-12 場:06 1R` 形式。続けて対象場の馬場情報（クッション値・含水率など）を追記する。詳細は「馬場状態」参照 |

Dify 側の入力変数は従来どおり `url` / `remarks` の 2 つだけです（変数追加は不要）。馬場情報は `remarks` に文字列として差し込まれます。

Queue consumer が `DIFY_API_URL` へ `POST` する JSON:

```json
{
  "inputs": {
    "url": "https://jra.jp/JRADB/accessD.html?CNAME=pw01dde0106202604030120260912/4B",
    "remarks": "2026-09-12 場:06 1R"
  },
  "query": "2026-09-12 場:06 1R",
  "response_mode": "streaming",
  "user": "cloudflare-queue-worker"
}
```

| キー | 型 | 意味 |
| --- | --- | --- |
| `inputs.url` | 文字列 | 馬柱（出馬表）の JRA URL |
| `inputs.remarks` | 文字列 | 任意の備考。日付・場・R をテキストで付与 |
| `query` | 文字列 | Workflow API の必須項目ではない。チャットアプリ向けに同じ文を付けている |
| `response_mode` | 文字列 | `streaming`（SSE）。`workflow_finished` まで読む |
| `user` | 文字列 | Dify API 必須の実行ユーザー識別子 |

1 開催日 × 1 場につき 12 通（1R〜12R）送ります。実際に Dify へ送ったメッセージの判定は次のとおりです。同時実行数 N を超えた分は Dify を呼ばず、試行回数を増やさずにキューへ戻します（詳細は「同時実行数」）。

| 結果 | 動作 |
| --- | --- |
| `workflow_finished` かつ `status=succeeded` | ack（成功）。途中に failed / exception / node_retry があれば `dify_error` も送る |
| SSE `error` で message に timeout / timed out | ack（再実行しない。Dify 側では完了していることが多い）。`dify_error`（`outcome=timeout`）は送る。`race_failed` は送らない |
| HTTP 408 / 504 / 524、またはストリーム切断 | ack（再実行しない）。`dify_error` は送る。`race_failed` は送らない |
| 上記以外のエラー（LLM／実行失敗、429 のレート制限など） | 最大 3 回リトライ。途中でもノードの異常があれば `dify_error`（`NOTIFY_DIFY_ERROR_MODE=all` のとき）。尽きると `dify_error` のあと `race_failed`（Webhook 未設定ならメール）して ack。通知が失敗しても ack と試行回数は変えない |
| 課金切れ・クォータ超過（`category=llm_billing_or_quota`） | そのレースはやり直さない。すぐ最終失敗として `dify_error` のあと `race_failed`。同じ開催日の 2 件目以降はログだけ |

チェックサムは場・回次・日次・月・日を、それぞれ十の位と一の位に分けて足します。2026-06 から 2026-10 の実 URL（小倉の場コード 10、函館の日次 10〜12、2026-10-18 の新潟・東京・京都を含む）で、同じ seed が場をまたいで一致することを確認しています。ある場だけ合わせたいときは `/seed` でその場の 1R URL を入れ、その場・年・回だけ別の seed を保存します。共通 seed は変わりません。

## Webhook 通知

レースが再試行を終えて最終的に失敗したとき（`race_failed`）と、一括投入（Cron、`/run`、`/seed` の再投入）が終わったとき（`batch_completed`）に、運用 Bot の受け口へ JSON を 1 回 POST します。それに加えて、Dify のストリームで途中ノードが失敗したときや、ワークフローが失敗・部分成功・停止・タイムアウト・切断で終わったときに `dify_error` を送ります。`race_failed` は最終失敗のままです。タイムアウト／切断では `race_failed` は送りません。通知の失敗でジョブを失敗させたり、Queue の再試行を足したりはしません。待ちは約 10 秒で、本文は読みません。ログに出すのは `type` と HTTP ステータスだけで、URL とキーは出しません。

Dify に渡す `inputs` と `query` は変えていません。通知はストリームを読むついでに足しただけです。

bashira 版（`jra-bashira-pipeline` 0.4.0 以降）と同じく、次の Secret を使います。値はこのリポジトリに置きません。`npx wrangler secret put` か、ダッシュボードの Settings → Variables and Secrets で入れます。`secret put` はそれ自体がデプロイです。通知が要らないときは置かないでください。

- `NOTIFY_WEBHOOK_URL`
- `NOTIFY_WEBHOOK_KEY`

`NOTIFY_WEBHOOK_KEY_HEADER` は Secret ではなく平文の変数です。`wrangler.jsonc` には入れていません。未設定または空白ならヘッダー名は `Authorization` で、値は `Bearer` のあとにキーを付けたものです。`Authorization` という名前は大文字小文字を問いません。それ以外のヘッダー名のときは、`Bearer` を付けず、キーをそのままそのヘッダーに入れます。キーが空なら認証ヘッダーは付けません。`Content-Type` と `Content-Length` はキーのヘッダーには使わず、本文は JSON のまま送ります。

別のヘッダー名をデプロイのあとも残すときは、`vars` に `NOTIFY_WEBHOOK_KEY_HEADER` を足してください。ダッシュボードだけに置いた平文変数は、次の `wrangler deploy` で消えることがあります。

未設定時の動作:

| 出来事 | `NOTIFY_WEBHOOK_URL` がある | 無い、または空白 |
| --- | --- | --- |
| レースの最終失敗 | Webhook のみ。届かなくてもメールには戻さない | 従来のメール（`EMAIL` と宛先があるとき） |
| 途中ノードなどの `dify_error` | Webhook のみ | 送らない（メールは無い） |
| 一括投入の完了 | Webhook のみ | 送らない（完了のメールは元々無い） |
| 馬柱 URL の検証失敗 | 従来のメール | 従来のメール |

一括完了は、その日のレースを Queue に入れ終えた時点です。Queue の各レースが Dify を終えるまで待ちません。一括完了の件数を数える KV は足していません（Free プラン向けに、その通知は fetch 1 回だけです）。課金切れの抑制だけ、既存の `CHECKSUM_SEED` に開催日 1 件の印を置きます。bashira 版に `batch_completed` は無く、開催日バッチが上限で失敗したときの `batch_failed` があります。こちらは成功側の完了なので `batch_completed` にしています。

最終失敗の例（値はダミー）:

```json
{
  "type": "race_failed",
  "pipeline": "jra-dify-pipeline",
  "race_key": "20260912-06-01",
  "run_id": "dummy-run",
  "phase_at_failure": "dify",
  "error": "HTTP 500: dummy",
  "category": "workflow_failed",
  "attempts": 4,
  "http_status": 500,
  "inspect_path": "/verify?date=2026-09-12&venue=06&race=1",
  "jobs_path": "/run?date=2026-09-12&venue=06&race=1",
  "occurred_at_jst": "2026-09-11T16:45:01+09:00"
}
```

`race_key` は bashira と同じ `YYYYMMDD-場コード2桁-レース番号2桁` です。`run_id` は Dify の workflow run id で、ストリームに無ければ空文字です。`phase_at_failure` は常に `dify` です。`category` は下の `dify_error` と同じ分類です。既存の項目はそのままです。`http_status` は本文から読めたときだけ入ります。`inspect_path` と `jobs_path` は、この Worker の `/verify` と `/run` です（bashira の `/admin/inspect` と `/admin/jobs` ではありません）。`pipeline` はこの Worker であることを受け口が区別するためのフィールドです。

### 途中エラー `dify_error`

ストリーミングの `node_finished` と `node_retry` を、実行中に集めます。実行後の Service API ではノード単位の結果が取れないためです。`node_started` は読み飛ばします。成功したノードは集めません。集めるのは `node_id`、`title`、`node_type`、`status`、`error`、`retry_index` です。exception（異常処理の Default Value / Fail Branch）の `error` は `outputs.error_type` と `outputs.error_message` だけで、ノードの出力本文は入れません。`node_retry` の `status` は `retry` です。件数は 12 件、`error` は 240 文字、`node_id` / `title` / `node_type` は 80 文字で切ります。`workflow_run_id` と、`workflow_finished` の `status` / `exceptions_count` も残します。

各試行の終わりに、次のどれかに当てはまれば、その試行につき 1 回だけ送ります。

- ノードの失敗（`failed` / `exception` / `node_retry`）が 1 件以上あった。ワークフローが最後に成功した場合も含む
- ワークフローが `partial-succeeded` / `failed` / `stopped` で終わった
- タイムアウトまたは切断で終わった。それまでに集めたノードのエラーを添える

`NOTIFY_DIFY_ERROR_MODE` で量を絞れます。

| 値 | 動き |
| --- | --- |
| `all`（既定） | 上の条件なら、再試行の途中でも送る |
| `final_only` | その試行でリトライが終わるときだけ送る（成功、タイムアウト、切断、最後の失敗、課金切れ） |
| `off` | `dify_error` は送らない。`race_failed` はこれまでどおり |

同じ試行で `dify_error` と `race_failed` の両方を送るときは、`dify_error` を送り終えてから `race_failed` を送ります。最終失敗では両方が届きます。通知の POST が失敗しても ack と再試行回数は変えません。

`category` は次のいずれかです。大文字小文字は区別しません。

| `category` | いつ |
| --- | --- |
| `llm_billing_or_quota` | quota、RESOURCE_EXHAUSTED、billing、dunning、402、credit。429 でもこの文言があればこちら |
| `rate_limit` | 課金文言が無い 429、rate limit、too many requests |
| `node_error` | ノードの failed / exception / retry で、上のどちらでもない |
| `timeout` | タイムアウトで終わった |
| `disconnect` | 切断で終わった |
| `workflow_failed` | ノードの失敗が無く、ワークフローや HTTP が失敗した |

課金切れとクォータ超過は、やり直しても直りません。`category` が `llm_billing_or_quota` のときは、そのレースの再試行をやめて、すぐ最終失敗にします。`dify_error`（モードが `off` でなければ）のあとに `race_failed` も送ります。`outcome` は `failed` です。他のレースの投入は止めません。Dify への同時実行数も変えません。

同じ開催日に全レース分の通知が届かないよう、既存の `CHECKSUM_SEED` に `dify_billing_notified:YYYY-MM-DD` を TTL 48 時間で置きます。書き込みは、その日の印が無いときの 1 回だけです。届いた 1 件の `dify_error` には `suppress_following: true` が付き、同じ日の他のレースも同じ理由で失敗する可能性が高いことを示します。2 件目以降は `dify_error` も `race_failed` も送らず、ログ `dify_billing_suppressed` だけです。そのレース自体は ack して再試行しません。

途中エラーの例（値はダミー）:

```json
{
  "type": "dify_error",
  "pipeline": "jra-dify-pipeline",
  "race_key": "20260912-06-01",
  "date": "2026-09-12",
  "run_id": "dummy-run",
  "workflow_run_id": "dummy-run",
  "attempt": 1,
  "final": true,
  "outcome": "failed",
  "workflow_status": "failed",
  "exceptions_count": 1,
  "node_errors": [
    {
      "node_id": "node-llm-1",
      "title": "LLM",
      "node_type": "llm",
      "status": "failed",
      "error": "[gemini] You exceeded your current quota",
      "retry_index": 0
    }
  ],
  "category": "llm_billing_or_quota",
  "occurred_at_jst": "2026-09-11T16:45:01+09:00",
  "jobs_path": "/run?date=2026-09-12&venue=06&race=1",
  "suppress_following": true
}
```

`date` は `race_key` の日付（`YYYY-MM-DD`）です。`occurred_at_jst` は必ず入ります。`run_id` と `workflow_run_id` は同じ workflow run id です。`attempt` は 1 始まりの試行回数、`final` はこの試行でリトライが終わるかです。`outcome` は `succeeded` / `retrying` / `failed` / `timeout` / `disconnect` です。`jobs_path` は `race_failed` と同じ `/run` です。`suppress_following` は、その開催日の課金切れ通知の先頭の 1 件だけに付きます。

一括完了の例（値はダミー）:

```json
{
  "type": "batch_completed",
  "pipeline": "jra-dify-pipeline",
  "date": "2026-09-12",
  "source": "cron",
  "enqueued": 24,
  "skipped_venues": ["06"],
  "occurred_at_jst": "2026-09-11T16:45:01+09:00"
}
```

`source` は `cron`、`run`、`seed` のいずれかです。`skipped_venues` は、Cron と `/run` ではパラメータエラーで入れなかった場、`seed` では再検証に通らなかった場です。

### テスト送信 `POST /notify/test`

認証は `/run` や `/concurrency` と同じです。Cloudflare Access の Service Token（`CF-Access-Client-Id` と `CF-Access-Client-Secret`）か、`Authorization: Bearer` に `PREDICT_SECRET` を付けて呼びます。パスをアプリで分けているときは、Access に `notify/test` を追加し、AUD が既存と違うときは `CF_ACCESS_AUD` にカンマ区切りで足します。秘密の値自体はこのリポジトリに書きません。

Webhook が未設定なら `503` と `{"ok":false,"error":"webhook_not_configured"}` です。届いたときは `200`、受け口が 2xx 以外または通信失敗のときは `502` です。応答に URL とキーは入れません。

クエリが無ければ `type` は `race_failed` で、`test` が `true`、`category` は `workflow_failed` です。`race_key` は `20990101-01-01`、`run_id` は `test`、`attempts` は `0` です。レースは動きません。予想も投入しません。

途中エラーの形を確かめるときは `?type=dify_error` です。`test` は `true`、ダミーの `node_errors` が 1 件入り、既定の `category` は `llm_billing_or_quota` で `suppress_following` も `true` です。`&category=node_error` のように、上の分類名を指定するとその値になります。未知の `category` は既定に戻します。この URL も予想は投入しません。

マージ後の確認は、開催日の `/run` ではなく次です。`PREDICT_SECRET` を Authorization に付けます。

```bash
curl -X POST \
  -H "Authorization: Bearer $PREDICT_SECRET" \
  "https://jra-dify-pipeline.hdsk.workers.dev/notify/test?type=dify_error"
```

分類を明示するとき:

```bash
curl -X POST \
  -H "Authorization: Bearer $PREDICT_SECRET" \
  "https://jra-dify-pipeline.hdsk.workers.dev/notify/test?type=dify_error&category=llm_billing_or_quota"
```

応答が `200` なら受け口まで届いています。`502` は受け口が 2xx 以外、または通信失敗です。`503` は Webhook 未設定です。本文に URL とキーは出ません。

既定の `race_failed` を Service Token で送る場合:

```bash
curl -X POST \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  "https://jra-dify-pipeline.hdsk.workers.dev/notify/test"
```

`PREDICT_SECRET` で呼ぶ場合:

```bash
curl -X POST \
  -H "Authorization: Bearer $PREDICT_SECRET" \
  "https://jra-dify-pipeline.hdsk.workers.dev/notify/test"
```

`POST /notify/test` の Worker 側の認証は `authorizePredict` で、`/run` と同じ関数です。サービストークンだけで `200` か `502` が返れば、Worker は JWT の `common_name` を許可しています（`503` の `webhook_not_configured` も認証は通ったあとです。`401` は Worker がトークン名を拒否したときです）。パスをアプリで分けているときは、この結果はパス `notify/test` の Access ポリシーしか見ていません。パス `run` を同じトークンで通すかは、開催の無い日付で確かめます。`1999-01-01` は開催表に無いので、認証のあと `404` になり、Queue にも Webhook の `batch_completed` にも載りません。

```bash
curl -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  "https://jra-dify-pipeline.hdsk.workers.dev/run?date=1999-01-01&venue=06&race=1"
```

本文が `No schedule found for date: 1999-01-01` なら、Access と Worker の両方をサービストークンだけで通過しています。`401` は Worker の拒否、Access のログイン画面やブロックはパス `run` のポリシー側です。開催日の `/run` はここで呼ばないでください。レースを Queue に入れます。

## 各場 1R の URL 検証とメール通知

Cron および `/run` はキュー投入の直前に、**選択に含まれる各場の 1R だけ** JRA 公式ページを GET し、エラーページでないかを確認します。`race=8` のように 1R が選択に無いときは、この検証は走りません。そのレースはチェックサムで URL を作って投入します。前回の投入や失敗は見ておらず、同じレースを重ねて入れられます。不正な CNAME でも HTTP は 200 のまま「パラメータエラー」ページになるため、ステータスではなく本文（`パラメータエラー` / `error.css` / `.error_code`、出馬表マーカー欠落）で判定します。

| 結果 | 動作 |
| --- | --- |
| 出馬表（OK） | その場の 1〜12R を通常どおり投入 |
| パラメータエラー等 | その場の全レースを投入スキップし、メール通知（設定時）。本文に `/seed` へのリンクを付ける。Access 通過後、失敗した場の正しい 1R URL を入れると、その場・年・回の seed だけを更新し、失敗していた場を各場の seed で Queue へ再投入する |
| 取得失敗（ネットワーク等） | メール通知（設定時）しつつ、その場は投入を続行。seed は変えない |

通知には [Cloudflare Email Service](https://developers.cloudflare.com/email-service/)（検証済み Destination 宛て）を使います。外部のメール API キーは不要です。

前提（ダッシュボード）:

1. `koumeinowana.info` を Cloudflare に追加し、ネームサーバを向けて **Active**
2. Email Routing で自分のメールを Destination address に追加し **Verify**
3. （初回）Email Routing を有効化すると MX 等が自動追加される

Worker 側（`wrangler.jsonc` の `vars` に `NOTIFY_EMAIL` / `NOTIFY_FROM` を書いてデプロイ。ダッシュボードで変えたら config も合わせておく）:

```bash
npm run deploy
```

検証だけ試す（投入なし）:

```bash
curl -H "Authorization: Bearer $PREDICT_SECRET" \
  "https://jra-dify-pipeline.hdsk.workers.dev/verify?date=2026-09-12"
# 失敗時にメールも送る
curl -H "Authorization: Bearer $PREDICT_SECRET" \
  "https://jra-dify-pipeline.hdsk.workers.dev/verify?date=2026-09-12&notify=1"
```

成功時の例:

```
Verified 2 venue 1R URL(s) for 2026-09-12
06:1R ok 出馬表ページ https://jra.jp/...
09:1R ok 出馬表ページ https://jra.jp/...
```

エラー時は HTTP `422` と `error_page` 行が返ります。パラメータエラーの通知メールから `/seed` を開き、その場の正しい 1R URL を入れると、その場の seed が KV に保存されます。

### シード補正 `GET|POST /seed`

URL 生成の加算定数（seed）は、正しい 1R URL から逆算できます。月・日・日次は式に入っているので、場ごとの上書きが無い限り、同じ seed でその日の全場を作れます。ある場だけ外れたときだけ `/seed` でその場の 1R URL を入れます。更新されるのはその場・年・回の上書きだけで、共通 seed も他の場も変わりません。`formulaVersion` が 2 でない古い上書きは無視します。

1. メールのリンク `https://jra-dify-pipeline.hdsk.workers.dev/seed` を開く（Cloudflare Access）
2. 失敗した場の正しい 1R URL を貼る（PC の `jra.jp` でもスマホの `www.jra.go.jp` でも可）。複数場が失敗しているときは、場ごとに繰り返す
3. Worker が JRA で出馬表か確認し、その URL の場・年・回の seed だけを KV に保存する
4. 失敗していた日付・場の URL を、それぞれの seed で再生成し、検証に通った場を Queue へ投入する

場ごとの上書きがまだ無い場は、従来の共通キー `checksum_seed` を使います。共通キーも場ごとのキーも、`formulaVersion` が 2 でなければ無視して既定の `0x4B` に落ちます。`/seed` は共通キーを上書きしません。画面には共通シードと、保存済みの場・年・回ごとの値を出します。回次・日次が開催表と違う URL は拒否します（seed ではなく開催表の問題）。代替開催などで正しい 1R の日付が失敗記録と違う場合は、同じ場なら受け付けて失敗記録の日付を差し替えます。補正待ちの失敗が無いときは seed を更新できません。

CLI から試す場合:

```bash
curl -H "Authorization: Bearer $PREDICT_SECRET" \
  "https://jra-dify-pipeline.hdsk.workers.dev/seed"
curl -H "Authorization: Bearer $PREDICT_SECRET" \
  -d "url=https://jra.jp/JRADB/accessD.html?CNAME=..." \
  "https://jra-dify-pipeline.hdsk.workers.dev/seed"
```

## 馬場状態（クッション値・含水率）

`/run` および Cron 投入時に、JRA 公式の馬場情報を取得して**対象場の分だけを `remarks`（備考欄）に追記**します。設定は不要（常時有効）で、予測ロジック自体は Dify 側なので、備考欄のテキストを読んで予想に反映してください。取得に失敗しても投入は止めず、その回だけ馬場情報なしで送ります。取れないときは `/baba/latest` もこれまでどおり `502` です。保存した古い値では返しません。

### 実行場所

`wrangler.jsonc` の `placement.region` は `aws:ap-northeast-1` です。fetch ハンドラ（`/baba`、`/baba/latest`、`/run`、`/kick`、`/verify`、`/seed` など）は、AWS 東京に最も近い Cloudflare 拠点で動きます。Worker は AWS の中では動きません。URL と返す JSON の形は変えていません。

[Placement](https://developers.cloudflare.com/workers/configuration/placement/) は fetch ハンドラにだけ効きます。Cron の `scheduled` が行う馬場取得と各場 1R の検証、queue が行う Dify 呼び出しは、この指定では移動しません。Cron の馬場取得は失敗しても投入を止めないままです。queue は JRA を取りません。

ローカルの `npm run dev` は placement を再現しないので、JRA への接続元はそのマシンです。

`remarks` の例:

```
2026-09-13 場:06 1R ｜ 馬場[9月13日（日曜）7時00分] クッション値8.2 / 芝:重(含水率 ゴール前13.5 4角14.8) / ダート:重(含水率 ゴール前14.1 4角15.4) / 当日雨量1mm / 使用コース:Bコース（Aコースから3メートル外に内柵を設置） / 芝丈(cm) 芝野芝12から14 障害野芝12から14・洋芝12から16 / 芝の状態:3コーナーから4コーナーの内柵沿いに傷みがあります。
```

### 取り込むデータ

会場・計測ごとに次を取得します（`src/baba.ts`）。

| 項目 | 内容 |
| --- | --- |
| クッション値 | 数値（例 8.2） |
| 芝 含水率 | ゴール前・4 コーナーの 2 地点（%） |
| ダート 含水率 | ゴール前・4 コーナーの 2 地点（%） |
| 馬場状態区分 | 各含水率地点の色分け。`hard`=良 / `wet`=稍重 / `soft`=重 / `heavy`=不良（`baba2025.js` の定義に準拠） |
| 当日雨量 | 測定時刻までの雨量（mm）。注記がある計測のみ |
| 計測日時 | 例 `9月13日（日曜）7時00分` |
| 使用コース | 例「Bコース（Aコースから3メートル外に内柵を設置）」 |
| 芝丈 | 芝コース・障害コース × 野芝・洋芝（cm）。値のない項目・「なし」は省略 |
| 芝の状態 | 芝の傷み等のコメント |

ゴール前と 4 コーナーで区分が同じなら `芝:良(...)`、異なれば地点別に表記します。クッション値・含水率・当日雨量は計測ページ（フラグメント）から、使用コース・芝丈・芝の状態は各会場のインデックスページから取得します。

### クッション値が「取れない」問題について

馬場ページ（[index](https://www.jra.go.jp/keiba/baba/index.html) / [index2](https://www.jra.go.jp/keiba/baba/index2.html) / [index3](https://www.jra.go.jp/keiba/baba/index3.html)）は、クッション値が JS 描画のため単純な HTML 取得では見えません。ただし調査の結果、`baba2025.js` が相対パスの**静的 HTML フラグメントを ajax 読み込み**しているだけと判明しました。したがってヘッドレスブラウザは不要で、Worker から次を直接 GET すれば取得できます。

| URL | 内容 |
| --- | --- |
| `https://www.jra.go.jp/keiba/baba/_data_cushion.html` | クッション値（開催全場） |
| `https://www.jra.go.jp/keiba/baba/_data_moist.html` | 含水率（芝・ダート × ゴール前 / 4 コーナー、区分、当日雨量） |
| `index.html` / `index2.html` / `index3.html` | 使用コース・芝丈・芝の状態（同時開催の各場に 1 枚ずつ。会場は `<title>` で判別） |

これらは **Shift_JIS** なので `TextDecoder("shift_jis")` で復号します（Cloudflare Workers ランタイムでサポートを確認済み）。計測フラグメントは 1 ファイルに開催中の全場が入り、会場は `title`（会場名）で識別されるため、場コードへマッピングしています。インデックスページは会場ごとに分かれており、それぞれの `<title>馬場情報（〇〇競馬場）` から会場を判別します。

### 対象計測の選び方（タイミング）

Cron は前日 16:45 に翌日分を投入します。クッション値は開催当日の朝に計測・公開されるため、16:45 時点ではその日の実測はまだ存在しません。そこで**対象日と同月日の計測があればそれを、無ければその時点の最新（直近）計測**を付与します。つまり 16:45 投入時は「その時点で公開されている最新の馬場データ」が入ります。

### AI 向けエンドポイント `GET /baba/latest`

各場について **いま公開されている最新の計測 1 件だけ** を返します。認証なし・CORS 許可・キュー投入なし。Dify の HTTP リクエストツールやその他の AI から、開催当日朝に更新されたクッション値・含水率を読むための API です。過去の計測履歴は含めません。

| クエリ | 必須 | 説明 |
| --- | --- | --- |
| `venue` | いいえ | 場コード 2 桁（`06`）または会場名（`中山` / `中山競馬場`）。省略時は JRA が掲載している全場 |
| `format` | いいえ | `json`（既定）または `text`。`text` は `text` フィールドと同じ 1 行 1 場のプレーンテキスト |

JSON の主なフィールド:

| フィールド | 内容 |
| --- | --- |
| `fetchedAt` | この Worker が JRA を取りに行った時刻（ISO 8601） |
| `text` | AI がそのまま読める日本語サマリ（1 場 1 行）。`remarks` に入れる馬場文字列と同じ形式 |
| `venues[].venueCode` / `venueName` | 場コードと会場名 |
| `venues[].measuredAt` | 計測時刻の生文字列 |
| `venues[].cushion` | クッション値 |
| `venues[].turf` / `dirt` | `condition`（良 / 稍重 / 重 / 不良）、ゴール前・4 角の含水率 |
| `venues[].rainfallMm` | 当日雨量（mm）。注記が無い計測は `null` |
| `venues[].usedCourse` / `turfLength` / `turfCondition` | 使用コース・芝丈・芝の状態 |
| `venues[].summary` | その場の 1 行サマリ |

`Cache-Control: public, max-age=300` です。未知の `venue` は `400`、その場の掲載が無いときは `404`、JRA 取得失敗は `502` です。

```bash
# 全場の最新だけ（JSON）
curl "https://jra-dify-pipeline.hdsk.workers.dev/baba/latest"
# 中山だけ
curl "https://jra-dify-pipeline.hdsk.workers.dev/baba/latest?venue=06"
# プレーンテキスト（LLM に渡しやすい）
curl "https://jra-dify-pipeline.hdsk.workers.dev/baba/latest?format=text"
```

成功時の JSON 例:

```json
{
  "fetchedAt": "2026-09-18T12:00:00.000Z",
  "text": "中山(06) 馬場[9月18日（金曜）10時30分] クッション値9.6 / 芝:良(含水率 ゴール前13.1 4角14.1) / ダート:良(含水率 ゴール前7.3 4角7.4)",
  "venues": [
    {
      "venueCode": "06",
      "venueName": "中山",
      "measuredAt": "9月18日（金曜）10時30分",
      "cushion": 9.6,
      "turf": { "condition": "良", "goalCondition": "良", "corner4Condition": "良", "goal": 13.1, "corner4": 14.1 },
      "dirt": { "condition": "良", "goalCondition": "良", "corner4Condition": "良", "goal": 7.3, "corner4": 7.4 },
      "rainfallMm": null,
      "usedCourse": "Bコース（Aコースから3メートル外に内柵を設置）",
      "turfLength": "芝丈(cm) 芝野芝12から14 障害野芝12から14・洋芝12から16",
      "turfCondition": "3コーナーから4コーナーの内柵沿いに傷みがあります。",
      "summary": "馬場[9月18日（金曜）10時30分] クッション値9.6 / 芝:良(含水率 ゴール前13.1 4角14.1) / ダート:良(含水率 ゴール前7.3 4角7.4) / 使用コース:Bコース（Aコースから3メートル外に内柵を設置）"
    }
  ]
}
```

Cloudflare Access は `/run`・`/kick`・`/seed`・`/concurrency` だけに付けてください。`/baba/latest` まで保護すると AI から認証なしで読めなくなります。

### 確認用エンドポイント `GET /baba`

パースした馬場データの全計測を JSON で返します（認証なし・キュー投入なし・読み取り専用）。AI からは `/baba/latest` を使ってください。

```bash
# 全場の生データ（履歴を含む）
curl "https://jra-dify-pipeline.hdsk.workers.dev/baba"
# 対象日について各場で選ばれる計測（同日 or 直近）も含める
curl "https://jra-dify-pipeline.hdsk.workers.dev/baba?date=2026-09-13"
```

## Cloudflare へのデプロイ

GitHub の `main` にマージすると、Cloudflare が Workers Builds でデプロイします。`placement` は `wrangler.jsonc` に書いてあるので、既定の `npx wrangler deploy` のまま反映されます。手元から出すときは `npm run deploy` です。シークレット（`wrangler secret put`）はデプロイでは上書きされないので、キーの追加・変更だけ別途必要です。

初回セットアップの手順は公式の [Queues 入門](https://developers.cloudflare.com/queues/get-started/)、[Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)、[Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/) に沿っています。`wrangler.jsonc` 側の producer / consumer / Cron 定義は済みです。

### 1. ログイン

```bash
npx wrangler login
```

ブラウザで Cloudflare アカウントを許可します。

### 2. Queue を作成

デプロイより先に、バインド先のキューを作っておきます。名前は `wrangler.jsonc` の `jra-race-queue` と一致させてください。

```bash
npx wrangler queues create jra-race-queue
```

同じ名前のキューが既にある場合はスキップして構いません。1 つのキューに付けられる Worker consumer は 1 つだけです。

### 3. シークレットを登録

```bash
npx wrangler secret put DIFY_API_KEY
npx wrangler secret put DIFY_API_URL
```

必要なら:

```bash
npx wrangler secret put PREFIX_CODE
```

`wrangler secret put` は値を対話入力し、Worker の新しいバージョンとして即デプロイされます。初回はまだ Worker がなくても登録できます。後からコードと一緒に上げる場合は [シークレットファイル付きデプロイ](https://developers.cloudflare.com/workers/configuration/secrets/) も使えます。

```bash
npx wrangler deploy --secrets-file .env.production
```

`.env.production` はコミットしないでください。

### 4. Worker をデプロイ

通常は GitHub の `main` へマージすれば Cloudflare に出ます。手元から出す場合は `npm run deploy` です。シークレットは `secret put` 側です。

```bash
npm run deploy
```

成功すると `*.workers.dev` URL が表示されます。デプロイログに `schedule: 45 7 * * FRI` / `45 7 * * SAT` が出ていれば Cron は有効です。Cron の変更は反映まで数分かかることがあります。

### 5. 動作確認

別ターミナルでログを流してから確認します。一覧は `GET /`、キュー投入は認証付きの `/run` です。

ダッシュボードの設定確認:

- Workers & Pages → `jra-dify-pipeline`
- Settings → Triggers → Cron Triggers
- Workers → Queues → `jra-race-queue`

## ログの見方

この Worker が出す主なメッセージ:

| タイミング | レベル | 内容 |
| --- | --- | --- |
| Cron 発火 | `console.log` | `Cron 45 7 * * FRI target=YYYY-MM-DD`（式と JST 翌日。土曜は `45 7 * * SAT`） |
| Cron で開催なし | `console.log` | `No race scheduled for tomorrow: YYYY-MM-DD` |
| 1R URL 検証 | `console.log` / `console.error` | `1R verify YYYY-MM-DD 場:06 ok\|error_page\|fetch_failed ...` |
| メール通知 | `console.log` | `Notifying race URL failures for YYYY-MM-DD: N venue(s)` |
| キュー投入成功（Cron） | `console.log` | `Successfully enqueued N races for YYYY-MM-DD (seeds=04=0x4B(default),05=0x4B(default))`。場ごとの上書きがあるときは `04=0x10` のように source なし |
| シード更新後の再投入 | `console.log` | `Seed re-enqueue YYYY-MM-DD: N races, stillFailed=0 (04=0x10,05=0x4B(global))` |
| Queue バッチ開始 | `console.log` | `Queue batch size=N concurrency=3 (kv\|default) active=3 deferred=7` |
| 同時実行の余りを戻した | `console.log` | `Requeued N races above concurrency: 06:4R,...` |
| Dify 呼び出し直前 | `console.log` | `Executing Dify API (streaming, attempt=N): YYYY-MM-DD 場:06 1R <url>`。`attempt` は延期をまたいだ試行回数 |
| Dify 成功 | `console.log` | `Dify succeeded: ...` |
| Dify タイムアウト／切断 | `console.warn` | `Dify timeout\|disconnect (ack, no retry): ...` |
| Dify リトライ対象失敗 | `console.error` | `Dify retryable failure: ...` |
| Dify 課金切れ・クォータ超過 | `console.error` | `Dify billing or quota (final, no retry): ...` |
| 同じ日の課金切れを省いた | `console.warn` | `{"event":"dify_billing_suppressed","date":"YYYY-MM-DD","race_key":"...","category":"llm_billing_or_quota"}` |
| Dify 最終失敗（Webhook 未設定） | `console.log` | `Notifying Dify failure for ...` |
| Webhook | `console.log` / `console.error` | `{"event":"notify_sent","type":"dify_error","status":204}` または `notify_failed`。`type` は `race_failed` や `batch_completed` のこともある。URL とキーは出ない |
| 馬場取得の成功 | `console.log` | `baba_fetch_ok`。`colo` は外向き fetch の拠点（trace）。`requestColo` は `request.cf.colo`。`egressColo` / `loc` は trace。`placement` はリクエストの `cf-placement` |
| 馬場取得の失敗 | `console.error` / `console.warn` | `baba_fetch_failed`。cushion / moist は error、index は warn。`status` に 403 など。拠点フィールドは成功時と同じ |

`GET /` は馬柱 URL を 1 行ずつ返すプレーンテキストです。日付や場コードは本文に含みません。Queue にも載せません。

### リアルタイム（ターミナル）

```bash
npm run tail
```

流したまま別ターミナルで `curl` します。`Executing Dify API` が出れば consumer が動いています。`Failed to process` なら Dify の URL・キー・開始変数名を疑います。

```bash
npx wrangler tail --status error
```

### ダッシュボード

1. [Workers & Pages](https://dash.cloudflare.com/) → `jra-dify-pipeline`
2. **Logs** → **Live** でリアルタイム
3. **Observability** で過去ログの検索（`wrangler.jsonc` で有効化済み）
4. **Issues（問題検出）** で例外・5xx・`console.error` のグルーピング（`observability.issues.enabled` 済み。有効化後の新規障害のみ）

Cron の実行履歴は Worker の **Settings → Triggers** 付近の Cron Events（直近 100 件程度）でも見られます。

馬場の取得拠点は **Workers & Pages → `jra-dify-pipeline` → Observability** で見ます。成功は `baba_fetch_ok`、失敗は `baba_fetch_failed` です。`egressColo` と `loc` で外向き fetch の拠点を見ます。`loc` が `JP` なら日本です。colo の例は `NRT`、`KIX`、`FUK`、`OKA` です。403 は失敗ログの `status` です。応答の `cf-placement`（例 `remote-NRT`）は、次のようにレスポンスヘッダーでも確認できます。

```bash
curl -sS -D- "https://jra-dify-pipeline.hdsk.workers.dev/baba/latest?venue=05" -o /dev/null
```

戻すときは `wrangler.jsonc` から `placement` を消して再デプロイするか、現行 version へ rollback します。

```bash
npx wrangler rollback 9c7ed61e-7b69-4b72-af2b-f9572ddf33b1
```

アカウント全体の [telemetry query](https://developers.cloudflare.com/api/resources/workers/subresources/observability/subresources/telemetry/methods/query/) では、`$metadata.service` と全文検索の `needle` を同時に指定します。

```json
{
  "queryId": "baba-fetch-failed",
  "view": "events",
  "timeframe": { "from": 0, "to": 0 },
  "parameters": {
    "filterCombination": "and",
    "filters": [
      { "key": "$metadata.service", "operation": "eq", "type": "string", "value": "jra-dify-pipeline" }
    ],
    "needle": { "value": "baba_fetch_failed", "isRegex": false, "matchCase": false },
    "limit": 50
  }
}
```

`timeframe.from` / `to` は Unix ミリ秒です。成功だけ見るときは `needle.value` を `baba_fetch_ok` にします。応答ヘッダーの `cf-placement` はログの `placement` に入っているときだけ検索できます。付いていないときは `egressColo` と `loc` を見ます。403 の有無は `baba_fetch_failed` の `status` です。

## 手動実行

`GET /` は馬柱 URL を 1 行ずつ返すプレーンテキストです。Queue にも載せません。

予想（キュー投入）は `/run`（とスマホ向けフォーム `/kick`）です。認証が無いと動きません。

### スマホからキックする（`/kick`）

外出先では `https://jra-dify-pipeline.hdsk.workers.dev/kick` を開きます（Cloudflare Access）。今週の開催日から日付を選び、場とレース番号は空（全ての場 / 全レース）のままでも実行できます。同じ画面から馬場状態とシード補正にも行けます。

ブラウザでクエリ無しの `/run` を開いても同じフォームになります。`?date=` を付けた `/run` や `curl` は従来どおりすぐ投入します。

| クエリ | 必須 | 説明 |
| --- | --- | --- |
| `date` | いいえ | `YYYY-MM-DD`。省略時は JST の今日 |
| `venue` | いいえ | 場コード 2 桁。省略時はその日の全場 |
| `race` | いいえ | 1〜12。省略時は 1〜12R 全部 |

年ファイルに無い日、その日に無い場は `404`。`/run` 成功時は `200` と投入件数、続けて `場:R URL` の一覧です。

### Cloudflare Access（ブラウザ・無料枠）

Zero Trust の **Free**（50 ユーザーまで）で、ホストの **パス `/run`・`/kick`・`/seed`・`/concurrency`・`/stats/jockey-trainer`** を保護できます。`workers.dev` も対象にできます。Worker 全体の Access は付けないでください。`/` や `/baba/latest` までログイン必須になります。

`/run` 用のアプリに加え、同じポリシーで **パス `kick`** と **パス `seed`** のセルフホストアプリを追加します（AUD が別になるため）。`/kick` をまだ足していない間は、ブラウザで `/run` を開けば同じフォームが出ます。`/concurrency` を Service Token だけで叩くときは、パス `concurrency` のアプリも足します。Dify から成績を読むときは、パス `stats/jockey-trainer` のアプリを足します。curl が `Authorization: Bearer` に `PREDICT_SECRET` を付ける場合は、そのアプリが無くても Worker が受け付けます。Access がパスを先に止めているときは、Access を通る資格情報も要ります。

1. [Zero Trust](https://one.dash.cloudflare.com/) → Access → Applications → アプリケーションを追加
2. **セルフホストとプライベート** → **パブリックDNS**（プライベート宛先や Workers 全体保護は選ばない）
3. サブドメイン: `jra-dify-pipeline`、ドメイン: `hdsk.workers.dev`、パス: `run`（同様にパス `kick` と `seed`。Service Token で `/concurrency` を使うならパス `concurrency`、成績 JSON を配るならパス `stats/jockey-trainer` も）
4. ポリシー: Action Allow、Include → **Emails** に自分のメール
5. App Launcher / Cloudflare One Client 認証 / クライアントレスアクセスはオフ
6. 発行された **Application Audience (AUD) Tag** と、Settings の **Team domain**（`https://<team>.cloudflareaccess.com`）を控える
7. シークレット:

```bash
npx wrangler secret put CF_ACCESS_TEAM_DOMAIN
npx wrangler secret put CF_ACCESS_AUD
# パスごとに AUD が違う場合はカンマ区切り: <run-aud>,<kick-aud>,<seed-aud>,<concurrency-aud>,<stats-aud>
npx wrangler secret put CF_ACCESS_ALLOWED_EMAIL
# 任意。未設定ならトークン名 grok-bot-api だけを許可する（フル権限）
# npx wrangler secret put CF_ACCESS_ALLOWED_SERVICE_TOKENS
# 任意。common_name が Client ID のときだけ。Client Secret は入れない
# npx wrangler secret put CF_ACCESS_ALLOWED_CLIENT_IDS
# 任意。成績の GET/HEAD 専用。空なら誰も読み取り専用では通さない。Client Secret は入れない
# npx wrangler secret put CF_ACCESS_STATS_READ_SERVICE_TOKENS
# npx wrangler secret put CF_ACCESS_STATS_READ_CLIENT_IDS
```

ブラウザで `https://jra-dify-pipeline.hdsk.workers.dev/kick`（またはクエリ無しの `/run`）を開くと Cloudflare のログイン画面になります。Worker は `Cf-Access-Jwt-Assertion` の署名と AUD を検証し、許可した email なら通します。

Access を通したあとの `curl` には [Service Token](https://developers.cloudflare.com/cloudflare-one/identity/service-tokens/) か、下の `PREDICT_SECRET` を使います。Service Token は email が無いので、検証済み JWT の `common_name` がトークン名（既定 `grok-bot-api`）または `CF_ACCESS_ALLOWED_CLIENT_IDS` の Client ID と一致する必要があります。一致しない `common_name` は Worker が `401` を返します。

```bash
curl -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  "https://jra-dify-pipeline.hdsk.workers.dev/run?date=2026-09-12&venue=06&race=1"
```

`$CF_ACCESS_CLIENT_ID` と `$CF_ACCESS_CLIENT_SECRET` は手元の環境変数です。Secret の値はリポジトリに書きません。Access がリクエストに `Cf-Access-Jwt-Assertion` を付け、Worker はそれを検証します。

成績を Dify から読むだけの Service Token は、フル権限のリストには入れません。トークン名を `CF_ACCESS_STATS_READ_SERVICE_TOKENS` に、Client ID を使うなら `CF_ACCESS_STATS_READ_CLIENT_IDS` に書きます。Access アプリ（パス `stats/jockey-trainer`）のポリシーには、その読み取り専用トークンと、更新に使うフル権限（メールまたは既存の Service Token）の両方を Allow します。Worker は読み取り専用トークンの `POST` を `403` で拒否します。手順の詳細は「騎手・調教師の直近成績」を参照してください。

### PREDICT_SECRET（CLI・Access の代替）

ダッシュボードや Access から払い出される値ではありません。自分で文字列を作り、Worker のシークレットとして登録します。Access をまだ組まないとき、または `curl` からの自動化用です。

1. 十分長いランダム文字列を用意する（例）:

```bash
openssl rand -hex 32
```

2. 表示された値を手元に控え、Worker へ登録する。プロンプトにその文字列を貼る:

```bash
npx wrangler secret put PREDICT_SECRET
```

ダッシュボードなら Workers & Pages → `jra-dify-pipeline` → Settings → Variables and Secrets → Add secret。名前は `PREDICT_SECRET`、値は今作った文字列です。

登録後に Cloudflare から元の値を読むことはできません。忘れたら新しい文字列を `secret put` し直します。古い値は無効になります。

3. 使うときはヘッダに載せる:

```bash
export PREDICT_SECRET='手順1で控えた値'
curl -H "Authorization: Bearer $PREDICT_SECRET" \
  "https://jra-dify-pipeline.hdsk.workers.dev/run?date=2026-09-12&venue=06&race=1"
```

### デプロイ後（一覧）

```bash
curl "https://jra-dify-pipeline.hdsk.workers.dev/?date=2026-09-12"
```

1 レースだけキュー投入（推奨テスト）:

```bash
curl -H "Authorization: Bearer $PREDICT_SECRET" \
  "https://jra-dify-pipeline.hdsk.workers.dev/run?date=2026-09-12&venue=06&race=1"
```

その日の全レース（2 場なら 24、3 場なら 36）:

```bash
curl -H "Authorization: Bearer $PREDICT_SECRET" \
  "https://jra-dify-pipeline.hdsk.workers.dev/run?date=2026-09-12"
```

月曜開催の例:

```bash
curl -H "Authorization: Bearer $PREDICT_SECRET" \
  "https://jra-dify-pipeline.hdsk.workers.dev/run?date=2026-09-21"
```

### ローカル

プロジェクト直下に `.dev.vars` を置き（Git に含めない）:

```dotenv
DIFY_API_KEY=your-dify-api-key
DIFY_API_URL=https://api.dify.ai/v1/workflows/run
PREDICT_SECRET=local-dev-secret
# 任意: 馬柱 URL エラー通知と、Webhook 未設定時の最終失敗メール
# NOTIFY_EMAIL=you@example.com
# 任意: 最終失敗、途中エラー、一括完了の Webhook。値は書かない。ヘッダー名を変えるときだけ 3 行目
# NOTIFY_WEBHOOK_URL=
# NOTIFY_WEBHOOK_KEY=
# NOTIFY_WEBHOOK_KEY_HEADER=Authorization
# dify_error の量。未設定なら all。wrangler.jsonc の vars が既定
# NOTIFY_DIFY_ERROR_MODE=all
```

```bash
npm run dev
```

既定は `http://localhost:8787` です。Queue は Miniflare 上でシミュレートされます（[`wrangler dev --remote` は Queues 非対応](https://developers.cloudflare.com/queues/configuration/local-development/)）。

```bash
curl "http://localhost:8787/?date=2026-09-12&venue=06&race=1"
curl "http://localhost:8787/robots.txt"
curl "http://localhost:8787/baba/latest"
curl "http://localhost:8787/baba/latest?venue=06&format=text"
curl -H "Authorization: Bearer local-dev-secret" \
  "http://localhost:8787/verify?date=2026-09-12"
curl -H "Authorization: Bearer local-dev-secret" \
  "http://localhost:8787/run?date=2026-09-12&venue=06&race=1"
curl -H "Authorization: Bearer local-dev-secret" -H "Accept: text/html" \
  "http://localhost:8787/kick"
curl -H "Authorization: Bearer local-dev-secret" \
  "http://localhost:8787/seed"
curl -H "Authorization: Bearer local-dev-secret" \
  "http://localhost:8787/concurrency"
curl -H "Authorization: Bearer local-dev-secret" \
  -d "concurrency=4" \
  "http://localhost:8787/concurrency"
curl -H "Authorization: Bearer local-dev-secret" \
  "http://localhost:8787/stats/jockey-trainer"
```

ローカルで Cron 相当（`scheduled`）を試す場合は、公式の [ローカル Cron テスト](https://developers.cloudflare.com/workers/configuration/cron-triggers/#test-cron-triggers-locally) どおり次を叩きます。対象日は JST の翌日です。金・土 16:45 JST の発火でも同じです。

```bash
curl "http://localhost:8787/cdn-cgi/local/scheduled"
```

`wrangler dev` 実行中にターミナルで `s` を押しても scheduled を発火できます。

## 騎手・調教師の直近成績

`GET` / `HEAD /stats/jockey-trainer` は、騎手と調教師の直近成績 JSON を返します。Dify の HTTP リクエストツールから読む想定です。`POST` は同じ JSON を Workers KV（バインディング `CHECKSUM_SEED`）へ保存します。予想の実行や Queue には触れません。

| キー | 内容 |
| --- | --- |
| `stats:jockey_trainer:v1` | 現在の JSON |
| `stats:jockey_trainer:v1:prev` | 直前に保存していた JSON。初回の保存では作らない |

どちらも `checksum_seed:` では始まらないので、`/seed` が場ごとの seed を list する処理には出ません。`dify_concurrency` とも別キーです。

### 認証

| メソッド | 誰が通るか |
| --- | --- |
| `GET` / `HEAD` | フル権限（`/run` と同じ Access のメール、フル権限 Service Token、または `PREDICT_SECRET`）**または** 読み取り専用 Service Token |
| `POST` | フル権限だけ。読み取り専用トークンは `403` |
| それ以外 | `405`（`Allow: GET, HEAD, POST`）。認証の前に返す |

読み取り専用トークンは、検証済み JWT の `common_name`（トークン名は大文字小文字を無視、Client ID は区別する）、`common_name` が無いときの `sub`、または `common_name` が無いときの `CF-Access-Client-Id` が `CF_ACCESS_STATS_READ_*` と一致するときだけです。email がある JWT はユーザー認可なので、読み取り専用リストでは通しません。このリストは空が既定で、フル権限の既定名 `grok-bot-api` は自動では入りません。

読み取り専用トークンを `CF_ACCESS_ALLOWED_SERVICE_TOKENS` や `CF_ACCESS_ALLOWED_CLIENT_IDS` にも書くと、`/run` や `POST` を含むフル権限になります。Dify 用のトークンは読み取り専用リストだけにしてください。Client Secret は Worker の変数に入れません。

Access 側の設定:

1. Service Token を読み取り専用として 1 つ作る（既存のフル権限トークンとは別）
2. セルフホストアプリのパス `stats/jockey-trainer` を追加する。ポリシーの Include には、この読み取り専用トークンと、更新に使うフル権限（メールまたは既存の Service Token）を入れる
3. AUD が既存と違うときは `CF_ACCESS_AUD` にカンマ区切りで足す
4. トークン名を `CF_ACCESS_STATS_READ_SERVICE_TOKENS` に入れる。JWT の `common_name` が Client ID のときは `CF_ACCESS_STATS_READ_CLIENT_IDS` も入れる

```bash
npx wrangler secret put CF_ACCESS_STATS_READ_SERVICE_TOKENS
# common_name が Client ID のときだけ。Client Secret は入れない
npx wrangler secret put CF_ACCESS_STATS_READ_CLIENT_IDS
```

Dify や curl が Access に出すヘッダーは次のとおりです。値は手元の環境変数に置き、リポジトリや Worker の変数には書きません。

```bash
curl -H "CF-Access-Client-Id: $CF_ACCESS_STATS_READ_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_STATS_READ_CLIENT_SECRET" \
  "https://jra-dify-pipeline.hdsk.workers.dev/stats/jockey-trainer"
```

Access が `Cf-Access-Jwt-Assertion` を付け、Worker が署名・AUD・有効期限・issuer と読み取り専用リストを確認します。更新はフル権限で送ります。

```bash
curl -H "Authorization: Bearer $PREDICT_SECRET" \
  -H "Content-Type: application/json" \
  --data-binary @stats.json \
  "https://jra-dify-pipeline.hdsk.workers.dev/stats/jockey-trainer"
```

Access アプリがこのパスを先に止める構成では、`PREDICT_SECRET` だけでは Access を通れません。フル権限の Service Token を Access ポリシーに入れたうえで、Worker 側のフル権限リストにもそのトークンを入れます。

### `GET` / `HEAD`

未登録は `404` で `{"error":"not_found"}` です。保存値が JSON として壊れている、またはオブジェクトでないときは `502` です。`200` の本文は保存した JSON そのものです。

`200` のヘッダー:

| ヘッダー | 値 |
| --- | --- |
| `Content-Type` | `application/json; charset=utf-8` |
| `Cache-Control` | `private, max-age=300` |
| `X-Stats-Updated-At` | 保存 JSON の `updated_at` |
| `X-Robots-Tag` | `noindex, nofollow, noarchive`（他の応答と同じ） |

`HEAD` は同じステータスとヘッダーで、本文はありません。KV がバインドされていないときは `503` です。

### `POST`

`Content-Type` が `application/json`（`charset` 付き可）でないときは `415` です。ボディは 256KB までで、超えると `413` です。JSON として読めない、または次の条件を満たさないときは `400` と日本語の `message` です。保存済みの `updated_at` より古い時刻は `409` です。`?force=1` のときだけ上書きします（`force=true` では上書きしません）。時刻の比較は文字列ではなく、タイムゾーンを解釈した瞬間です。

成功時は `200` です。

```json
{"ok":true,"bytes":12345,"jockeys":120,"trainers":150,"updated_at":"2026-12-01T00:00:00.000Z","previous_updated_at":null}
```

`bytes` は保存した UTF-8 のバイト数、`jockeys` と `trainers` は件数です。`previous_updated_at` は直前のドキュメントに文字列の `updated_at` があったときだけその値で、無いときは `null` です。

### JSON

| フィールド | 条件 |
| --- | --- |
| `schema_version` | `1` |
| `updated_at` | タイムゾーン付き ISO8601（`Z` または `±HH:MM`）。現在時刻の 24 時間より先は不可 |
| `data_through` | 実在する `YYYY-MM-DD`。UTC のその日 00:00 が、現在時刻の 24 時間より先は不可 |
| `source` | 空白以外の文字を含む文字列 |
| `window.days` | 正の整数 |
| `window.min_starts` | 1 以上の整数 |
| `window.scope` | 空白以外の文字を含む文字列 |
| `shrinkage_k` | 0 より大きい数 |
| `prior_place_rate` | 0 以上 1 以下 |
| `tier_thresholds.high` / `low` | どちらも 0 以上 1 以下、かつ `low < high` |
| `jockeys` | 100 件以上 400 件以下のオブジェクト。空のキー（空白だけも含む）は不可 |
| `trainers` | 100 件以上 500 件以下のオブジェクト。空のキーは不可 |

各エントリ:

| フィールド | 条件 |
| --- | --- |
| `name` | 空白以外の文字を含む文字列 |
| `starts` | `window.min_starts` 以上の整数 |
| `top3` | 0 以上 `starts` 以下の整数 |
| `place_rate` | 0 以上 1 以下 |
| `shrunk_rate` | 0 以上 1 以下。かつ `(top3 + shrinkage_k * prior_place_rate) / (starts + shrinkage_k)` との差が 0.001 以内 |
| `tier` | `"high"`、`"mid"`、`"low"` のいずれか |

記載のないフィールドはそのまま保存し、`GET` で返します。`tier` が閾値と一致するかは見ません。

形の例です。この件数のままでは `POST` できません。`jockeys` は 100〜400 件、`trainers` は 100〜500 件にしてください。下の 1 件は `shrinkage_k = 10`、`prior_place_rate = 0.3` のときの計算例です。

```json
{
  "schema_version": 1,
  "updated_at": "2026-12-01T00:00:00Z",
  "data_through": "2026-11-30",
  "source": "集計ジョブ",
  "window": { "days": 365, "min_starts": 10, "scope": "中央" },
  "shrinkage_k": 10,
  "prior_place_rate": 0.3,
  "tier_thresholds": { "high": 0.4, "low": 0.2 },
  "jockeys": {
    "example-jockey": {
      "name": "騎手名",
      "starts": 20,
      "top3": 6,
      "place_rate": 0.3,
      "shrunk_rate": 0.3,
      "tier": "mid"
    }
  },
  "trainers": {
    "example-trainer": {
      "name": "調教師名",
      "starts": 20,
      "top3": 6,
      "place_rate": 0.3,
      "shrunk_rate": 0.3,
      "tier": "mid"
    }
  }
}
```

## 同時実行数

Dify へ同時に投げるレース数 N は、Worker が各 Queue バッチの先頭で KV から読みます。キーは `CHECKSUM_SEED` 名前空間の `dify_concurrency` です。未設定・壊れた値・読み取り失敗のときは **3** です。1〜10 の整数だけ保存できます。10 は `wrangler.jsonc` の `max_batch_size` と同じ上限です。これより大きくするには、`src/concurrency.ts` の `DIFY_CONCURRENCY_MAX` と `max_batch_size` を揃えてデプロイします。

N の変更はデプロイ不要です。次のバッチが KV を読み直します。isolate にはキャッシュしません。KV の伝播で、書いた直後のバッチが古い値を見ることがあります（おおよそ 60 秒以内に揃います）。

`wrangler.jsonc` の consumer:

- `max_batch_size`: 10（1 バッチで受け取れる上限。N の上限と同じ）
- `max_batch_timeout`: 5 秒
- `max_retries`: 3（Dify の失敗リトライ。同時実行のための戻しでは消費しない）
- `max_concurrency`: 1（バッチは同時に 1 本だけ。N 並列はバッチの中で行う）

`max_concurrency` を 1 にしてあるので、別のバッチが同じ時間に Dify を呼びません。バッチの先頭 N 件だけを並列に送り、それより後ろは同じキューへ新しいメッセージとして戻してから ack します。`retry()` で戻すと `attempts` が増え、Dify を呼ぶ前にリトライ上限へ届くため使いません。戻したメッセージには `priorAttempts` が付き、失敗判定の試行回数は延期の前から続きます。延期が一度も無いメッセージは、これまでどおりキューの `attempts` だけを見ます。

処理したメッセージの成功・タイムアウト／切断・失敗リトライは従来どおりです。最終回は試行回数 4（初回 + リトライ 3 回）で `race_failed` を通知して ack します。`NOTIFY_WEBHOOK_URL` があれば Webhook、無ければメールです。途中ノードの `dify_error` は、最終回でなくても `NOTIFY_DIFY_ERROR_MODE=all` なら送ります。課金切れだけは 1 回目で ack し、同じ開催日の通知は最初の 1 件です。

Dead Letter Queue は未設定です。リトライ対象のエラーが上限を超えた場合は通知のうえ ack します（タイムアウト／切断は最初から ack）。通知の POST が失敗しても、そのレースは ack したままです。

### `GET|POST|PUT /concurrency`

認証は `/run` と同じです。`Authorization: Bearer` に `PREDICT_SECRET` を付けるか、Cloudflare Access（ブラウザのログイン、または Service Token）を通します。Service Token を使う場合は、Access のパス `concurrency` を追加し、AUD が既存と違うときは `CF_ACCESS_AUD` にカンマ区切りで足します。秘密の値自体はこのリポジトリに書きません。

| メソッド | 動作 |
| --- | --- |
| `GET` | 現在の N。クエリは無視する（読むだけでは変わらない） |
| `POST` または `PUT` | N を保存する。クエリ `concurrency`、フォーム `concurrency=N`、JSON `{"concurrency":N}`、本文が整数だけ、のどれか |

成功時は JSON です。`source` は KV に値があるとき `kv`、未設定のとき `default` です。

```json
{"concurrency":3,"source":"default","min":1,"max":10,"default":3,"updatedAt":null}
```

範囲外・欠落は `400`。KV が無くて書けないときは `503`。認証が無いときは `/run` と同じ `401`、認証設定自体が無いときは `503` です。

```bash
# 現在値（未設定なら 3）
curl -H "Authorization: Bearer $PREDICT_SECRET" \
  "https://jra-dify-pipeline.hdsk.workers.dev/concurrency"

# 4 に変える。次のバッチから反映
curl -H "Authorization: Bearer $PREDICT_SECRET" \
  -d "concurrency=4" \
  "https://jra-dify-pipeline.hdsk.workers.dev/concurrency"

# JSON でも同じ
curl -H "Authorization: Bearer $PREDICT_SECRET" \
  -X PUT \
  -H "Content-Type: application/json" \
  -d '{"concurrency":3}' \
  "https://jra-dify-pipeline.hdsk.workers.dev/concurrency"
```

ログでは `Queue batch size=... concurrency=4 (kv)` と、Dify を呼んだ件数 `active`、戻した件数 `deferred` が出ます。`Executing Dify API` が同時に N 本を超えて並ばないことをここで確認できます。

投入済みをまとめて捨てる場合は、先に配信を止めてから purge します。1 件ずつの取り消しはできません。処理中のメッセージは残り得ます。

```bash
npx wrangler queues pause-delivery jra-race-queue
npx wrangler queues purge jra-race-queue
npx wrangler queues resume-delivery jra-race-queue
```

## 場コード

| コード | 競馬場 |
| --- | --- |
| 01 | 札幌 |
| 02 | 函館 |
| 03 | 福島 |
| 04 | 新潟 |
| 05 | 東京 |
| 06 | 中山 |
| 07 | 中京 |
| 08 | 京都 |
| 09 | 阪神 |
| 10 | 小倉 |
