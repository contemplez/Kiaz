# KIAZ プッシュ通知 Worker

Cloudflare Workers（無料枠）で動く、通知の登録受付と定期チェックのプログラムです。

- `POST /subscribe` 通知の登録・更新（地点・通知レベル）
- `POST /unsubscribe` 登録の削除
- `POST /test` テスト通知
- Cron（3時間ごと）: Open-Meteo の気圧予報を確認し、注意度が条件以上になりそうな登録者へ Web Push を送信

必要な設定: KV バインディング `SUBS`、シークレット `VAPID_PRIVATE_JWK`、変数 `VAPID_PUBLIC`。
秘密鍵はこのリポジトリに含めません。
