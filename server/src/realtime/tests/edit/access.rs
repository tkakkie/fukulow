use super::*;
use hooks::Phase;

#[fukulow_test::test]
async fn edit_live_and_replay_deny_guest_without_public_grant(pool: PgPool) {
    let f = fixture(&pool).await;
    let (guest, token) = guest(&pool, &f).await;
    let barrier = channel(&pool, f.organization, f.member, false).await;
    sqlx::query(
        "INSERT INTO channel_members (organization_id,channel_id,member_id) VALUES ($1,$2,$3)",
    )
    .bind(f.organization)
    .bind(barrier)
    .bind(guest)
    .execute(&pool)
    .await
    .unwrap();
    edit_denied(&f, f.channel, &token, barrier, &f.token).await;
}

#[fukulow_test::test]
async fn edit_live_and_replay_deny_dm_nonparticipant(pool: PgPool) {
    let f = fixture(&pool).await;
    let (peer, peer_token) = member(&pool, f.organization).await;
    let dm = super::super::dms::open(&f, peer).await;
    let (_, outsider_token) = member(&pool, f.organization).await;
    edit_denied(&f, dm, &outsider_token, f.channel, &peer_token).await;
}

async fn edit_denied(f: &Fixture, channel: Uuid, token: &str, barrier: Uuid, reader_token: &str) {
    let mut blocked = f.server.connect(token).await;
    let mut live = f.server.connect(reader_token).await;
    let original = post(f, channel).await;
    subscribe(&mut blocked, channel, 1).await;
    denied(&mut blocked, channel).await;
    subscribe(&mut live, channel, 1).await;
    ready(&mut live, channel, 1).await;

    let updated = edit(&mutation_app(f), &f.token, channel, &original, "edited").await;
    let live_edit = expect_live_edit(&mut live, &updated).await;
    f.state.message_delivery.flush().await;
    subscribe(&mut blocked, channel, 1).await;
    denied(&mut blocked, channel).await;
    // A successful subscribe drains queued live events before its acknowledgment.
    subscribe(&mut blocked, barrier, 0).await;
    ready(&mut blocked, barrier, 0).await;

    let mut replay = f.server.connect(token).await;
    subscribe(&mut replay, channel, 1).await;
    denied(&mut replay, channel).await;
    expect_replay_edit(f, reader_token, channel, &live_edit).await;
}

#[fukulow_test::test]
async fn edit_live_and_replay_fence_revoked_guest_public_grant(pool: PgPool) {
    queued_edit_denial(&pool, Loss::GuestGrant).await;
}

#[fukulow_test::test]
async fn edit_live_and_replay_fence_lapsed_dm_grant(pool: PgPool) {
    queued_edit_denial(&pool, Loss::DmGrant).await;
}

#[fukulow_test::test]
async fn edit_live_and_replay_fence_inactive_membership(pool: PgPool) {
    queued_edit_denial(&pool, Loss::Inactive).await;
}

#[fukulow_test::test]
async fn edit_live_and_replay_fence_stale_membership_revision(pool: PgPool) {
    queued_edit_denial(&pool, Loss::StaleRevision).await;
}

#[derive(Clone, Copy)]
enum Loss {
    GuestGrant,
    DmGrant,
    Inactive,
    StaleRevision,
}

async fn queued_edit_denial(pool: &PgPool, loss: Loss) {
    let f = fixture(pool).await;
    let (viewer, token, channel) = match loss {
        Loss::GuestGrant => {
            let (viewer, token) = guest(pool, &f).await;
            sqlx::query("INSERT INTO channel_members (organization_id,channel_id,member_id) VALUES ($1,$2,$3)")
                .bind(f.organization).bind(f.channel).bind(viewer).execute(pool).await.unwrap();
            (viewer, token, f.channel)
        }
        Loss::DmGrant => {
            let (viewer, token) = member(pool, f.organization).await;
            set_inactive(pool, &f, viewer, true).await;
            set_inactive(pool, &f, viewer, false).await;
            (viewer, token, super::super::dms::open(&f, viewer).await)
        }
        Loss::Inactive | Loss::StaleRevision => {
            let (viewer, token) = member(pool, f.organization).await;
            (viewer, token, f.channel)
        }
    };

    // Park the authorized socket on the Create so only the viewer can take the Edit gate.
    let mut live_control = f.server.connect(&f.token).await;
    subscribe(&mut live_control, channel, 0).await;
    ready(&mut live_control, channel, 0).await;
    let create_gate = hooks::register(channel, Phase::Live, 1);
    let original = post(&f, channel).await;
    create_gate.entered().await;

    let mut live = f.server.connect(&token).await;
    subscribe(&mut live, channel, 0).await;
    assert_eq!(event(&mut live).await["message"], original);
    ready(&mut live, channel, 1).await;
    let live_gate = hooks::register(channel, Phase::Live, 2);
    let updated = edit(&mutation_app(&f), &f.token, channel, &original, "edited").await;
    live_gate.entered().await;

    let mut replay = f.server.connect(&token).await;
    let replay_gate = hooks::register(channel, Phase::Frame, 2);
    subscribe(&mut replay, channel, 1).await;
    replay_gate.entered().await;
    apply_loss(pool, &f, viewer, channel, loss).await;
    if matches!(loss, Loss::Inactive | Loss::StaleRevision) {
        // A reconnect would authenticate again. Read the Edit page with the sockets' original revision.
        let page = messages::authorized_replay_page(
            &f.state.pool,
            f.organization,
            (viewer, 0),
            channel,
            1,
            2,
        )
        .await;
        assert!(
            matches!(page, Err(messages::MessageError::OrganizationUnavailable)),
            "expected database denial after Membership loss, got {page:?}"
        );
    }
    f.state
        .session_changes
        .recheck_subscriptions(
            &f.state.pool,
            crate::auth::SubscriptionScope::Member(f.organization, viewer),
        )
        .await;
    live_gate.release();
    replay_gate.release();
    create_gate.release();

    for viewer_socket in [&mut live, &mut replay] {
        match loss {
            Loss::GuestGrant | Loss::DmGrant => {
                super::super::access_loss::access_lost(viewer_socket, channel).await;
                subscribe(viewer_socket, channel, 1).await;
                denied(viewer_socket, channel).await;
            }
            Loss::Inactive | Loss::StaleRevision => {
                closed(viewer_socket, CLOSE_ORGANIZATION_UNAVAILABLE).await;
            }
        }
    }
    assert_eq!(event(&mut live_control).await["message"], original);
    let live_edit = expect_live_edit(&mut live_control, &updated).await;
    expect_replay_edit(&f, &f.token, channel, &live_edit).await;
}

async fn guest(pool: &PgPool, f: &Fixture) -> (Uuid, String) {
    let (id, token) = member(pool, f.organization).await;
    sqlx::query("UPDATE users SET role='guest' WHERE organization_id=$1 AND id=$2")
        .bind(f.organization)
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    (id, token)
}

async fn set_inactive(pool: &PgPool, f: &Fixture, viewer: Uuid, inactive: bool) {
    sqlx::query("UPDATE users SET deactivated_at=CASE WHEN $3 THEN now() END WHERE organization_id=$1 AND id=$2")
        .bind(f.organization).bind(viewer).bind(inactive).execute(pool).await.unwrap();
}

async fn apply_loss(pool: &PgPool, f: &Fixture, viewer: Uuid, channel: Uuid, loss: Loss) {
    let grant_change = match loss {
        Loss::GuestGrant => {
            "DELETE FROM channel_members WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3"
        }
        // Use a prior revision for this grant while both sockets retain the current Membership.
        Loss::DmGrant => {
            "UPDATE channel_members SET membership_revision=0 WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3"
        }
        Loss::Inactive | Loss::StaleRevision => {
            set_inactive(pool, f, viewer, true).await;
            if matches!(loss, Loss::StaleRevision) {
                set_inactive(pool, f, viewer, false).await;
            }
            return;
        }
    };
    let changed = sqlx::query(grant_change)
        .bind(f.organization)
        .bind(channel)
        .bind(viewer)
        .execute(pool)
        .await
        .unwrap();
    assert_eq!(changed.rows_affected(), 1);
}

fn mutation_app(f: &Fixture) -> Router {
    crate::app(
        f.state.clone(),
        crate::ServeOptions {
            delete_writes: true,
            ..Default::default()
        },
    )
}

async fn expect_live_edit(socket: &mut Client, updated: &Value) -> Value {
    let frame = event(socket).await;
    assert_eq!(frame["kind"], "edit");
    assert_eq!(frame["seq"], 2);
    assert_eq!(frame["message"]["id"], updated["message"]["id"]);
    assert_eq!(frame["message"]["body"], "edited");
    assert_eq!(frame["message"]["version"], 2);
    frame
}

async fn expect_replay_edit(f: &Fixture, token: &str, channel: Uuid, live_edit: &Value) {
    let mut replay = f.server.connect(token).await;
    subscribe(&mut replay, channel, 1).await;
    assert_eq!(&event(&mut replay).await, live_edit);
    ready(&mut replay, channel, 2).await;
}
