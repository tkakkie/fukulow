# Spec

Record cross-client contracts, accepted limits and approved behaviour that code, tests and `openapi.json` cannot yet describe. Mark approved, unimplemented behaviour as proposed. Once implemented, keep only its contract. Omit REST shapes, status tables, test name lists, implementation history and code constants. [One home per fact, replace or merge updates](workflow.md#13-splitting-a-doc).

## Terms (English in code/API, Japanese in UI)
Account/アカウント, Organization/組織, Member/メンバー, Role (Owner/オーナー, Admin/管理者, Member/メンバー, Guest/ゲスト), Invite/招待, Deactivation/無効化,
Channel/チャンネル (public/private or DM), Channel manager/チャンネル管理者, Topic/トピック, Message/メッセージ, Saved Message/保存済みメッセージ, Reply/返信, Reply chain/返信のつながり,
Move to topic/トピックに移動, Direct message (DM)/ダイレクトメッセージ, Mention/メンション, Unread/未読,
Reaction/リアクション, Attachment/添付ファイル, Search/検索, Notification/通知, Edit/編集, Delete/削除,
Archive/アーカイブ, Sign in/ログイン, Settings/設定, section/セクション, Other Channels/その他のチャンネル.

Channel manager/チャンネル管理者 names the private Channel grant right (`manager`), independent of Organization Role. A usable manager also includes an Owner/Admin with a usable grant; neither kind bypasses Channel access.

## Model
- A DM is a Channel of kind `dm` for one immutable pair of Members; it has no name, visibility or Topics. Public/private Channels have kind `channel`. The [DM contract](spec/dms.md) specifies access, renewal and discovery; the Topic rules below apply only to kind `channel`.
- A channel's timeline shows messages that have no topic (topic = null).
- Reply: a message may reply to another message. Replies form a chain, shown together in a right-side panel.
- A reply chain can be moved to a topic under the channel. A Topic begins with its first Message or a Move. Empty Topics retain their identity and read positions and stay out of Topic lists.
- Messages inside a topic are shown only in the topic. The main timeline shows one summary line per topic, at the topic's latest activity (a derived display).
- No threads. No calls (use external OSS if ever needed).

## MVP
Sign in, organization, channels, topics, reply chains, DM, unread/mention, basic search.
Later: attachments, reactions, push notifications, bots/webhooks, OIDC.

## Parts
- [Accounts](spec/accounts.md): Accounts and Memberships; Password and Account Session security; Members, Roles and Invites; Channel membership and Channel managers; Setup.
- [Attachments](spec/attachments.md): upload, download, charges, purge (#1550, proposed).
- [Channels](spec/channels.md): Channel rename and archive (#410, implemented).
- [Deployment](spec/deployment.md): Proxy and sign-in limits; Database deployment and upgrade (#194 B); Deployment (#194 C); HTTP availability; Operations: backup and restore (#198 C).
- [Realtime](spec/realtime.md): Real-time sync contract; Mention and Mention unread (#152, implemented); Message body formatting (#628, implemented); Organization activity notices (#307, implemented); Desktop notifications (#413, approved, not implemented).
- [Direct messages](spec/dms.md): DM pair/grant lifetimes, permissions, send eligibility, durable discovery and acceptance gates (#151).
- [Saved Messages](spec/saved.md): Personal saves, current access and unavailable items (#1578).
- [Sections](spec/sections.md): Personal layout, effective access, ordering, concurrency and REST contract (#204, implemented).

## Performance targets (first)
One node: 10k concurrent connections, thousands of message writes/s. Measure with load tests before optimizing.
