# UI rules

Shared web UI rules beyond code and tests (#200): layout, navigation, tokens, components, states, a11y, keyboard, copy. Layout A2 (boards A2 to A2-4); this doc wins over [mockups](https://claude.ai/artifact/DsU9pFNvLgGfBkimjCSZm5). UI-only sync/send; follow `docs/spec/realtime.md` (C1–C10, P1–P8). One home per fact; update by replacement or merge. [Writing rules](workflow.md#13-splitting-a-doc)

## 1. Layout
- Left to right (§4 tokens): **rail** (`--rail-width`: logo, navigation, presence, settings, self), rounded **チャンネル column** (`--channel-col-width`, `--navbox`), fluid rounded **main** card (minimum `--main-min-width` only at widths >= 960px), rounded **right panel** card (`--panel-width`, opens/closes).
- Separate surfaces by tone, radius and `--region-gap`, never lines.
- Each チャンネル in the column is an accordion row. Open rows show that チャンネル's recent and Unread トピック first (up to 5), then `すべてのトピック(n)›` to open the panel's トピック tab. Leave room for personal sections (#204).
- Place Channel creation before the チャンネル list so loading rows cannot move the form under the pointer. Reserve space for the permission hint so revalidation cannot move the rows.
- Main shows one **view** (a チャンネル's main timeline or one トピック view). Its Composer is part of that view and posts to it.
- The panel holds one **layer** (tabs トピック / 概要 / メンバー or a 返信のつながり).
- Each timeline in main or the panel has its own scroll container. The page never scrolls. Prevent text forcing width with `min-width: 0` on flex/grid children and `overflow-wrap: anywhere` in Message bodies.

## 2. Navigation: トピック and 返信のつながり
- Open a トピック view from a トピック in the チャンネル column, a トピック summary line, the panel's トピック tab or the command palette. It replaces the main timeline. Its header shows `# チャンネル ›` and a back button to the main timeline.
- A Message's `返信 n件›` or reply action opens its 返信のつながり in the right panel over the current tab. Header `‹` appears only if a tab was open and returns to it. `×` closes the panel. No deeper stack.
- URL: `/o/{organization_id}/c/{channel_id}`, optional `/t/{topic_id}`, `?panel=topics|overview|members|reply:{message_id}`, `?m={message_id}&s={created_seq}` (Message link, resolved via history API; `aria-current="true"` highlight) and `/o/{organization_id}/saved` (`保存済み`; an item pushes its Message link). URLs are hints only; API decides access (C9/C10); unavailable targets show §5's state.

| Action | History | Main | Panel | Focus |
|---|---|---|---|---|
| Select a チャンネル (column, palette, `Alt+↓`) | push | its main timeline | a tab stays open, re-scoped; a 返信のつながり closes | Composer |
| Open a トピック view (any source) | push | that トピック | unchanged; phone: the panel layer is dropped | Composer |
| Back button in a トピック view | replace with this チャンネル's timeline URL, keeping `panel` | main timeline | unchanged | that トピック's summary line if rendered, else Composer |
| Open a tab (header button, `⌘.`) | push | unchanged | tab | panel heading (`tabindex="-1"`) |
| Switch tab | replace | unchanged | other tab | the tab |
| Open a 返信のつながり | push; replace if one is already open | unchanged | 返信のつながり | its reply Composer |
| `‹` in a 返信のつながり | replace with the current main URL plus the previous tab | unchanged | the tab | the tab |
| `×`, `Esc` | replace without `panel` (never pops; older entries stay, so Back may reopen a panel) | unchanged | closed | the control that opened the panel; if gone, the main Composer |
| Browser/OS Back | the browser pops | from the URL | from the URL | as for the matching row above |
| Direct link or reload | one entry, no synthetic parents | from the URL | from the URL | Composer; in-app `‹` replaces with the parent level (panel -> view -> チャンネル list), so it never leaves the app |
- Desktop notification click ([N6](spec/realtime.md#desktop-notifications-413-approved-not-implemented-p3)): focus the page. If `data` differs from the current Session or Organization, open nothing; else do an authorized read fenced like N6 and open the scope by the URL rules or follow C6/C9/C10. Never navigate from `data` alone.
- Every view change is announced once through the page live region (§6): `# チャンネル名`, `トピック名` or `保存済み`.

## 3. Responsive
| Width | Rail | チャンネル column | Main | Right panel |
|---|---|---|---|---|
| >= 1280px | shown | shown | shown | pushes main narrower |
| 960-1279px | shown | shown | shown | overlays main from the right |
| 600-959px | shown | drawer from rail's チャンネル button; closes on selection or `Esc` | shown | overlays, `min(var(--panel-narrow-max), 100%)` wide |
| < 600px (phone) | bottom tab bar | its own screen | its own screen | its own full screen |

- Script reads these widths only through `MediaQuery` (`svelte/reactivity`) with the CSS media query strings, from one shared definition.
- When the right panel overlays main, use no scrim and keep main usable and scrollable.
- Phone (A2-4): one screen at a time (チャンネル list -> view -> panel layer). Header `‹` always goes up one level, replacing the entry if the previous entry is not that parent (§2). Browser/OS Back pops real history: up a level after in-app navigation, possibly out of app from a direct link. Show the bottom tab bar only at the チャンネル list level.
- At 320 CSS px, cards, dialogs and Composers fit with no horizontal scroll or clipped actions (WCAG 1.4.10). At 200% text zoom all actions remain reachable. Touch targets measure at least `--touch-target` on each axis (phone and other defaults in `web/src/app.css`).
- Drafts: one per target (Organization, チャンネル, トピック or none, reply root or none) in an Account Session memory store outside per-Organization controllers. Organization switching, navigation, resizing and level changes keep drafts. Adapters only read and forward intents (#97).
- Submit atomically moves draft text to the pending send and empties the Composer. Acknowledgements never touch drafts, so new text stays.
- Sign-out, Account Session replacement and Account switching clear drafts; never in web storage, lost on reload/close. `beforeunload` for non-empty drafts and pending sends is best effort, especially on phones.

## 4. Design tokens
Values in `web/src/app.css` under `:root`; each colour token is declared once with `light-dark()`, and `color-scheme` keeps both the system setting and the manual theme working (§7). Components use tokens only. No literal colours, radii or font sizes.

| Token | Use |
|---|---|
| `--app` | page behind regions |
| `--navbox` | チャンネル column |
| `--surface` | main/panel cards and dialogs |
| `--bg` | Composer, summary lines, chips inside cards |
| `--hover` | rows and quiet buttons on hover |
| `--text` / `--text2` / `--muted` | body / secondary / meta |
| `--border` | decorative separators only |
| `--border-input` | input and control boundaries |
| `--primary` / `--on-primary` | buttons, Unread badge, selection |
| `--tint` / `--on-tint` | selected row, active tab |
| `--link` | links |
| `--focus` | focus ring |
| `--amber` / `--on-amber` | logo (Ink body with amber eyes, not teal), @ badge, micro-interactions; never use `--amber` for text on light; use `--on-amber` on the amber fill |
| `--logo-ink` | logo eye ring and pupils in both themes; not for UI text or surfaces |
| `--mention` / `--on-mention` | Message that mentions you |
| `--danger` / `--danger-bg` | errors |
| `--info-bg` / `--on-info` | connection status and notices, never amber |

- Allowed pairs in both themes: `--text`, `--text2`, `--muted` on `--app`, `--navbox`, `--surface`, `--bg`, `--hover`, `--tint`, `--mention` (lowest computed 4.52:1, light `--muted` on `--hover`). Each `--on-*` on its fill (amber pair 6.9:1). `--link`, `--primary`, `--danger` on `--surface` and `--bg`, and `--danger` on `--danger-bg`. `--border-input` and `--focus` reach 3:1 on `--surface`, `--bg` and `--app`. No inputs on `--hover`. Check any other pair the same way in its PR.
- Type: `--font-sans` (Inter for Latin and digits, then CSS fallbacks). Root size in §7, rem scale `--font-size-12` (meta), `--font-size-13`, `--font-size-14`, `--font-size-15` (body), `--font-size-17` (view title), `--font-size-20` (page title). Use `--line-height-message` for Messages. Weights: `--font-weight-regular`, `--font-weight-medium`, `--font-weight-semibold`.
- Spacing scale: `--space-4`, `--space-8`, `--space-12`, `--space-16`, `--space-24`. Radii: `--radius-8` for rows/inputs, `--radius-10` or `--radius-12` for buttons/chips/Messages, `--radius-16` for regions/Composer and `--radius-avatar` for avatars.
- Always show `--focus-ring` with `--focus-offset` on `:focus-visible` only.
- Style state from its ARIA attribute (e.g. `aria-selected`, `aria-current`, `aria-expanded`), never a parallel class.
- Panel slide, hover and badge pop use the `--duration-fast`, `--duration-normal`, `--duration-panel` scale and `--ease-out`. No motion under `prefers-reduced-motion: reduce`.

## 5. Components and states
Compose screens from the shared components (one per kind) in `web/src/ui/`: Button (primary, secondary, quiet, icon), Input/Textarea, Chip, Badge (Unread count, @), ListRow (チャンネル, トピック), MessageRow, ReactionBar, ReactorListDialog, ReactionPickerDialog, ReadMarker, TopicSummaryLine, Panel (back/close header, tabs), Dialog, StatusBanner, EmptyState, Skeleton. Give one-off styles a PR reason.

- Use the native element when it provides the behaviour (`<dialog>`, `<details>`, `<form>` submit, `required`); script only the rules in this doc (IME, busy, focus targets). A native element never relaxes §6 or §9.

- `Button` accepts `tabindex` (`0 | -1`) and `buttonRef` to keep pointer buttons out of `Tab` but focusable.
- `MessageRow` gives each timeline one confirmed row `tabindex={0}` (active, else latest, §9); `Tab` enters without clearing drafts, and active-row links, Reaction chips and actions share `tabindex={0}`. Row `Enter`/`R` passes `rowRef`; reply click (`tabindex={-1}`) passes `buttonRef`.
- Reactions (#629): `ReactionBar` shows count chips (`aria-current="true"` read-only; `aria-pressed="true"` writable) in `--tint`/`--on-tint`, opening paged `ReactorListDialog` (`名前（無効）`). `reactionWritesEnabled` gates writes and `ReactionPickerDialog` (300 ms settle, one in flight per (Message, emoji), 20-distinct limit allowing joins).
- Edit/Delete (#287): edited Messages show muted `(編集済み)` without re-announcing; deleted roots show `このメッセージは削除されました` without meta/actions; `messageWritesEnabled` gates `編集`/`削除`, `E`/`Delete`, inline edit (`Esc` -> row focus) and delete `<dialog>` (cancel focused).
- Saved Messages (#1578): row action `保存`/`保存を解除` (`aria-pressed`); `保存済み` view (rail, palette `保存済みを開く`) lists newest first, roving `↑`/`↓`, `Enter` open, unsave focus (next/previous/heading), `unavailable_count` notice with confirm `<dialog>` (`表示できない保存をまとめて解除`, also on the 1,000-cap error).
- Composer: `:query` opens the emoji listbox (`Enter`/`Tab` accepts, §9 `Tab` exception); `太字にする`/`インラインコードにする` wrap single-line selections or insert pairs, return focus, and refuse disabled/composing/multiline/delimiter/Mention-split ranges.
- `Timeline`, `TopicView` and `ReplyPanel` share the Timeline and Viewport Controllers (§8).
- Sender labels: show authorized Messages once positioned after a short bounded wait for first-page author names, rendering `メンバー` for pending or unknown authors and updating labels in place when names arrive without remounting rows or re-announcing; see §10 for deactivated authors.

Render states consistently (A2-2); each fixed-copy state is one component and views pass only its actions.

| State | Shows | Rules |
|---|---|---|
| Loading | Skeleton rows, `aria-busy="true"` | no spinner text; after 10 s still loading, show the retryable error |
| Empty | EmptyState: what is empty + what to do | Composer stays usable |
| Error, retryable | message + `再試行` | network/5xx/1011; keeps what is already shown |
| Error, not retryable | message + where to go | no retry button |
| チャンネル unavailable (C9) | `このチャンネルは利用できません` + `チャンネル一覧へ` | Disable Composer. No retry loop. Reselect to try again. The action shows the チャンネル list (desktop column, tablet drawer, full screen on phone), then focuses its visible heading (`tabindex="-1"` if needed). Never focus a hidden element |
| 組織 unavailable (C10) | `この組織は利用できません` + `メンバー資格を再確認` / `組織を切り替える`; no チャンネル retry/list action | Terminal until explicit re-selection. No auto reconnect, resubscribe or send retry for this 組織; other 組織 unaffected. Keep loaded Messages and drafts visible. Say access was lost and pending Messages could not be confirmed, never unsent |
| Reconnecting | StatusBanner `再接続しています…` (visual only, announcement in §6) | Keep content and send behaviour. Show banner only after 2 s offline |
| Sending | Message with `送信中…` in `--text2` | resolved by C5 |
| Send throttled | `送信が混み合っています。しばらくしてから自動で再送します。` in `--text2` + `破棄` | C6 automatic retry; no manual resend or edit; readable status text without a live role (§6) |
| Send outcome unknown | `送信を確認できませんでした。` + `再送する` / `破棄` | network error, timeout, lost ack, retryable 503: `再送する` resends with the same `client_message_id` (C6); no `編集` (a new key could duplicate a committed Message) |
| Send refused | reason + `編集して送り直す` / `破棄` | 400/403/404/409/413/415: never resent (C6); `編集して送り直す` moves text into the Composer and removes the failed one; if a draft exists, asks `入力中の下書きを置き換えますか？` (`置き換える` / `キャンセル`, keeping both on cancel); offered only while the チャンネル accepts sends |
| Send failed, target unavailable | text stays visible and selectable on the failed Message + `破棄` | C9/C10 terminal state wins over both rows above: no `再送する` or `編集して送り直す`, not hidden behind a disabled button; C6 unchanged; only that チャンネル or 組織 is affected |
| After `破棄` | the Message is removed | focus goes to the Composer |
| New Messages below | `新着 n件 ↓` button | only when not pinned (§8) |
| Unread marker offscreen | `最初の未読へ ↑`/`↓` | top centre, main/トピック only; not live (§8) |
| Sign in | board A2-3 | an ended Account Session (4001 or 401, S4 and C6) shows `ログインの有効期限が切れました。` |
| Auth operation pending | sign-in, Invite acceptance and recovery buttons disabled | one shared guard until the request and state transition finish; no queued submissions |
| Invite acceptance session 401 | error + `ログアウトして続ける` | explicit click only; waits for sign-out 204/401, then clears the error for manual resubmission; keeps the Invite and sign-in route |
| Invite sign-out failure | `ログアウトできませんでした。通信状況を確認して、もう一度お試しください。` | keeps Invite and the action; no acceptance request |

## 6. Accessibility baseline
- WCAG 2.2 AA. Labelled `nav` for rail and チャンネル column, labelled `aside` for panel, `main` for main; one `h1` per view; skip link `メッセージへ移動` first.
- Use labelled lists of `article` Messages without live roles (no `role="log"`: older pages, gap fills, reordering and トピック summary moves change earlier rows).
- One polite `role="status"` per page is the sole live region for these events. Banners have no live role. Announce each live Message from someone else in the current view once after its 2 s window closes (`田中 美咲: 本文の先頭 80 文字`, or `新着メッセージ n件` for several in that window). The up-to-2 s delay for a single Message avoids duplicates.
- While sender lookup is pending, hold that Message and later Messages in the view until the ready prefix can enter the 2 s window. Settled omission or failure uses `メンバー`. View change or teardown drops deferred Messages.
- Also announce view changes (§2) and connection changes (after the 2 s delay). Never announce initial history, older pages, gap fills, reconnect replay, reordering, summary moves, Unread badge or read-marker changes, own sends or their confirmations. Errors needing action use `role="alert"` once.
- Full keyboard use (§9), visible focus (§4), action focus (§2, §5). After send, keep Composer focus. Enter never sends while composing (`isComposing` or `keyCode 229`).
- Icon-only buttons include the shortcut in `aria-label`, e.g. `パネルを閉じる(Esc)`.

## 7. Theme and text size
- Per-device settings in the rail's 設定 dialog. Theme: `システムに合わせる` (default, `prefers-color-scheme`), `ライト`, `ダーク`. Size: `小`, `標準` (default), `大`, `特大`. Scale root font in `web/src/app.css`: `html` for 標準, `data-text-size` values `s`, `l`, `xl` for 小, 大, 特大. Browser zoom still works.
- The sole web-storage exemption is `web/src/ui-settings.ts` (#48): `fukulow.ui.theme` (`light | dark`, absent = system) and `fukulow.ui.text-size` (`s | l | xl`, absent = standard). Validate reads and remove unknown values, using defaults. Storage errors use in-memory defaults. Test that no other key or value can be stored. The same PR must enforce the only-file storage exemption in the web-boundary check with a negative test.
- Apply in `main.ts` before mount. No inline script (CSP, #197).

## 8. Timeline scroll
- Main, Topic and Reply timelines mount viewport rows with 560px overscan (ResizeObserver on attached rows; one persistent IntersectionObserver for presentation). Spacers use `--row-space`; native scroll anchoring is off so the shared controller preserves the anchor.
- Arrow/Home/End navigate retained Message IDs and mount their destination before focus; Tab enters one mounted confirmed row. Evicted focus falls back to the Composer. A visit's Unread marker returns when its row is mounted again.
- Pinned = scrolled to within 64px of the bottom. When pinned, new Messages keep the view at the bottom; when not pinned, the position does not move and `新着 n件 ↓` appears.
- First confirmation of your send can scroll to bottom and exit Search, even after an unknown outcome. Newer viewport input preserves position and Search. Geometry-only overlay scrollbar drags cannot override placement.
- Older pages, gap fills and reordering above viewport keep the first visible Message at the same offset (measured anchor, not only `overflow-anchor`); focus stays.
- Selecting another Message in the same Reply chain reveals it. A cached target fully in view keeps scroll position and virtual list; offscreen targets mount before reveal. The active navigation anchor stays available separately from bounded history.
- Main and トピック snapshot read position on entry, page older history to the first other-sender Unread above it and open there with `ReadMarker` (`未読`) kept for the visit. With no Unread, open pinned at bottom without a marker. Until positioned (#968), keep rows mounted, hidden and inert under `Skeleton` (`aria-busy`), Composer usable. On boundary failure, 10 s timeout or own confirmed send with scroll intent intact, open at bottom without a marker; late boundaries add none. While offscreen/evicted, show `最初の未読へ ↑`/`↓` (palette `最初の未読へ移動`, no shortcut) to reveal/focus it as close to the top as scrolling allows (next row if deleted/Moved; page older if evicted, keep scroll/focus on error).
- Confirmed Messages of the active scope are marked presented when inside the timeline viewport while selected and `document.visibilityState === 'visible'`. Hidden tabs, `TopicSummaryLine` and `ReplyPanel` never advance reads.

## 9. Keyboard and command palette
Keyboard first: every action has a keyboard path; frequent ones have shortcuts and a visible control. `⌘` on macOS is `Ctrl` elsewhere.
| Keys | Action | Where |
|---|---|---|
| `⌘K` | command palette (search and move, actions); also the rail's 検索 button | everywhere, also in text fields |
| `⌘/` | shortcut list | everywhere |
| `⌘.` | open or close the right panel; also the header buttons | everywhere |
| `Alt+↑` / `Alt+↓` | previous / next チャンネル or トピック in column order | not in a text field that has text |
| `Alt+Shift+↑` / `Alt+Shift+↓` | previous / next with Unread | same |
| `Esc` | close the topmost layer: menu, palette or dialog, then the panel; from a Message row, back to the Composer | not while the IME is composing |
| `↑` / `↓`, `Home` / `End` | move between Messages (roving `tabindex`) | a focused Message row |
| `Enter` or `R` | open 返信のつながり of focused Message | a focused Message row |
| `L` / `Q` / `S` | copy link / quote into Composer / save or unsave, of focused Message | a focused Message row |
| `↑` | focus the latest Message | an empty Composer, no IME |
| `Enter` / `Shift+Enter` | send / new line | Composer |
- Conflicts: browser, OS and screen-reader shortcuts are not overridden (`⌘W/T/N/L/R/F`, `⌘[ ]`, `Alt+←/→`, `Tab`, `F6`). One deliberate exception: `Ctrl+K`/`⌘K`, which Chrome on Windows uses for address-bar search; a chat convention, always paired with the visible 検索 button. Regions are reached by landmarks and the skip link, not by a shortcut.
- Matching: exact modifiers only; ignore events with `defaultPrevented`; the IME wins while composing (`isComposing`, `keyCode 229`); in text fields text editing wins for every key without `⌘`, except `↑` in an empty Composer. Row keys act only when the row itself is the event target, never a control inside it.
- One keymap module drives handlers, shortcut list, palette hints and labels. No remapping yet.
- Palette (board A2-1, Tweaks): modal `dialog` with `combobox`/`listbox` (`aria-activedescendant`), grouped as チャンネル, トピック (loaded lists; server Search is separate) and 操作 (incl. `保存済みを開く`) with shortcuts. Traps focus; `Esc` restores invoker focus; moves apply §2 focus rules.

## 10. Japanese copy
- Every Message view and announcement retains `名前（無効）` for deactivated authors (full-width parentheses, no space). Long names truncate with an ellipsis keeping `（無効）` visible, revealing the full name on hover, row focus and tap, and as ordinary accessible text. Never use colour alone.
- Polite plain tone (です・ます), short; no exclamation marks; no blame.
- Errors say what happened and what to do. Omit raw codes, HTTP status and English error values.
- Desktop notifications (#413): `新しいダイレクトメッセージがあります` for DMs, else `新しいメンションがあります`; no body, sender, names or count.
- Use action labels on buttons (§5).
- Unread badges use `未読 n件` as their accessible label (`Badge`); timeline read marker uses `未読` (`ReadMarker`); Reaction chips announce `<label> n件` (plus `（リアクション済み）` when own), picker trigger `リアクションを追加`.
- Use the terms in `docs/spec.md`.
- Channel `説明` uses `説明を追加` / `説明を編集`, an `n/250` scalar counter, and `保存` / `キャンセル`. Refusals use `説明を編集する権限がありません。` / `アーカイブ済みのチャンネルの説明は編集できません。` ; over 250 locally `説明は250文字以内で入力してください。`, server `invalid input` `説明は250文字以内にし、改行以外の制御文字（タブなど）を含めないでください。`
- Channel creation: `公開範囲` groups native radios `公開` (default) / `非公開`. `can_create_channels` gates the form (hidden for Guests). Success resets to `公開`; refusal keeps selection. Capability revalidation keeps an allowed form and input focus mounted while submission waits; a confirmed denial removes it.
