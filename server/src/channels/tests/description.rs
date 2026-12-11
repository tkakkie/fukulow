use super::{archive::grant, *};
use crate::channels::activity::{Activity, Notice, Registration};
use futures_util::FutureExt;
use std::time::Duration;

struct DescriptionFixture {
    app: Router,
    state: AppState,
    activity: Activity,
}

#[derive(Clone, Copy)]
struct Target {
    org: Uuid,
    id: Uuid,
}

impl Target {
    fn new(org: Uuid, channel: &Value) -> Self {
        Self {
            org,
            id: channel["id"].as_str().unwrap().parse().unwrap(),
        }
    }

    fn path(self) -> String {
        format!("/api/v1/orgs/{}/channels/{}", self.org, self.id)
    }

    async fn row(self, pool: &PgPool) -> Option<(String, String, Option<String>)> {
        sqlx::query_as(
            "SELECT xmin::text, ctid::text, description FROM channels WHERE organization_id=$1 AND id=$2",
        )
        .bind(self.org)
        .bind(self.id)
        .fetch_optional(pool)
        .await
        .unwrap()
    }
}

impl DescriptionFixture {
    async fn new(pool: &PgPool) -> Self {
        let state = AppState::for_test(pool.clone()).await;
        let app = crate::app(state.clone(), Default::default());
        let activity = Activity::default();
        state
            .session_changes
            .set_activity(Arc::new(activity.clone()));
        Self {
            app,
            state,
            activity,
        }
    }

    async fn observe(&self, token: &str) -> Registration {
        self.activity.drained().await;
        self.activity
            .register(&extract_auth(self.state.clone(), token).await)
    }

    async fn edit(&self, token: &str, target: Target, input: Value) -> Response {
        request(&self.app, "PATCH", &target.path(), token, input).await
    }

    async fn save(&self, token: &str, target: Target, value: &str) {
        let response = self.edit(token, target, json!({"description":value})).await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        assert!(to_bytes(response.into_body(), 1).await.unwrap().is_empty());
    }

    async fn silent(&self, observers: &[&Registration]) {
        self.activity.drained().await;
        for observer in observers {
            assert!(observer.next().now_or_never().is_none());
        }
    }

    async fn control(&self, token: &str, target: Target, value: &str) {
        let observer = self.observe(token).await;
        self.save(token, target, value).await;
        let row = request(&self.app, "GET", &target.path(), token, Value::Null).await;
        assert_eq!(row.status(), StatusCode::OK);
        assert_eq!(
            body(row).await["description"],
            json!((!value.is_empty()).then_some(value))
        );
        self.activity.drained().await;
        assert_eq!(
            observer.next().now_or_never().unwrap().unwrap().event,
            Notice::ChannelListChanged
        );
    }
}

#[fukulow_test::test]
async fn description_denials_preserve_rows_and_publish_nothing(pool: PgPool) {
    let f = DescriptionFixture::new(&pool).await;
    let org = organization(&pool).await;
    let owner = member(&pool, org, Uuid::new_v4(), "owner").await;
    let admin = member(&pool, org, Uuid::new_v4(), "admin").await;
    let regular_id = Uuid::new_v4();
    let regular = member(&pool, org, regular_id, "member").await;
    let guest_id = Uuid::new_v4();
    let guest = member(&pool, org, guest_id, "guest").await;
    let granted_guest_id = Uuid::new_v4();
    let granted_guest = member(&pool, org, granted_guest_id, "guest").await;
    let manager_id = Uuid::new_v4();
    let manager = member(&pool, org, manager_id, "member").await;
    let foreign_org = organization(&pool).await;
    let foreign_owner = member(&pool, foreign_org, Uuid::new_v4(), "owner").await;

    let public = create(&f.app, &owner, "Public", "public").await;
    let private = create(&f.app, &manager, "Managed", "private").await;
    grant(&pool, org, &public, granted_guest_id).await;
    grant(&pool, org, &private, regular_id).await;
    let public = Target::new(org, &public);
    let private = Target::new(org, &private);
    let foreign = Target::new(
        foreign_org,
        &create(&f.app, &foreign_owner, "Foreign", "public").await,
    );
    let dm = request(
        &f.app,
        "POST",
        &format!("/api/v1/orgs/{org}/dms"),
        &owner,
        json!({"member_id": regular_id}),
    )
    .await;
    assert!(dm.status().is_success());
    let dm = Target::new(org, &body(dm).await);
    let missing = Target {
        org,
        id: Uuid::new_v4(),
    };
    let archived = create(&f.app, &manager, "Archived", "private").await;
    grant(&pool, org, &archived, regular_id).await;
    let archived = Target::new(org, &archived);
    f.save(&manager, archived, "Kept while archived").await;
    archive::patch(&f.app, &manager, &archived.path(), json!({"archived":true})).await;

    let no_access = (StatusCode::NOT_FOUND, "channel not found");
    let forbidden = (StatusCode::FORBIDDEN, "forbidden");
    let no_org = (StatusCode::NOT_FOUND, "organization_unavailable");
    for (case, (token, route, actual, error, control, allowed)) in [
        (&regular, public, public, forbidden, &owner, public),
        (&granted_guest, public, public, forbidden, &admin, public),
        (&regular, private, private, forbidden, &manager, private),
        (&guest, public, public, no_access, &admin, public),
        (&owner, private, private, no_access, &manager, private),
        (&admin, private, private, no_access, &manager, private),
        (
            &owner,
            Target {
                org,
                id: foreign.id,
            },
            foreign,
            no_access,
            &foreign_owner,
            foreign,
        ),
        (&owner, foreign, foreign, no_org, &foreign_owner, foreign),
        (&owner, missing, missing, no_access, &owner, public),
        (&admin, dm, dm, no_access, &owner, public),
        (
            &owner,
            dm,
            dm,
            (StatusCode::BAD_REQUEST, "dm_channel_fixed"),
            &owner,
            public,
        ),
        (
            &manager,
            archived,
            archived,
            (StatusCode::CONFLICT, "channel_archived"),
            &manager,
            private,
        ),
        (&regular, archived, archived, forbidden, &manager, private),
    ]
    .into_iter()
    .enumerate()
    {
        let watcher = f.observe(control).await;
        let actor = f.observe(token).await;
        let before = actual.row(&pool).await;
        let control_before = allowed.row(&pool).await;
        expect_error(
            f.edit(token, route, json!({"description":"Denied description"}))
                .await,
            error.0,
            error.1,
        )
        .await;
        assert_eq!(actual.row(&pool).await, before, "denial {case}");
        assert_eq!(allowed.row(&pool).await, control_before, "denial {case}");
        f.silent(&[&watcher, &actor]).await;
        f.control(control, allowed, &format!("Authorized control {case}"))
            .await;
    }
}

#[fukulow_test::test]
async fn description_rechecks_role_grant_and_revision_under_lock(pool: PgPool) {
    use crate::{
        auth::SessionFirstOrganizationAuth,
        channels::archive::{UpdateChannelRequest, update_channel},
        test_support::{Blocked, Count, wait_blocked},
    };
    use axum::extract::Path;

    let f = DescriptionFixture::new(&pool).await;
    let org = organization(&pool).await;
    let owner = member(&pool, org, Uuid::new_v4(), "owner").await;
    let admin_id = Uuid::new_v4();
    let admin = member(&pool, org, admin_id, "admin").await;
    let public = Target::new(org, &create(&f.app, &owner, "Public", "public").await);
    let private = create(&f.app, &owner, "Private", "private").await;
    grant(&pool, org, &private, admin_id).await;
    let private = Target::new(org, &private);
    let before_auth = extract_auth(f.state.clone(), &admin).await;
    let stale_observer = f.observe(&admin).await;
    for (case, (target, change, status, code)) in [
        (private, "DELETE FROM channel_members WHERE organization_id=$1 AND member_id=$2 AND channel_id=$3", StatusCode::NOT_FOUND, "channel not found"),
        (public, "UPDATE users SET role='member' WHERE organization_id=$1 AND id=$2 AND $3::uuid IS NOT NULL", StatusCode::FORBIDDEN, "forbidden"),
        (public, "UPDATE users SET deactivated_at=now(), role='admin' WHERE organization_id=$1 AND id=$2 AND $3::uuid IS NOT NULL", StatusCode::NOT_FOUND, "organization_unavailable"),
        (public, "UPDATE users SET deactivated_at=NULL WHERE organization_id=$1 AND id=$2 AND $3::uuid IS NOT NULL", StatusCode::NOT_FOUND, "organization_unavailable"),
    ].into_iter().enumerate() {
        let watcher = f.observe(&owner).await;
        let before = target.row(&pool).await;
        let mut blocker = pool.begin().await.unwrap();
        let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()").fetch_one(&mut *blocker).await.unwrap();
        auth::organizations::lock_organization(&mut blocker, org).await.unwrap();
        let task = tokio::spawn(update_channel(
            State(f.state.clone()),
            SessionFirstOrganizationAuth(Some(before_auth.clone())),
            Ok(Path((org, target.id))),
            ApiJson(UpdateChannelRequest::Description { description: "Denied after auth".into() }),
        ));
        wait_blocked(&pool, Blocked::LockBehind(pid), Count::Exactly(1), Duration::from_secs(3)).await;
        sqlx::query(change).bind(org).bind(admin_id).bind(target.id).execute(&mut *blocker).await.unwrap();
        blocker.commit().await.unwrap();
        expect_error(task.await.unwrap().unwrap_err().into_response(), status, code).await;
        assert_eq!(target.row(&pool).await, before);
        f.silent(&[&watcher, &stale_observer]).await;
        f.control(&owner, target, &format!("Authorized control {case}")).await;
        if case >= 2 {
            f.silent(&[&stale_observer]).await;
        } else {
            // The current-revision Admin can still read the public Channel after demotion.
            let _ = stale_observer.next().now_or_never();
        }
    }
    f.control(&admin, public, "Fresh revision").await;
    f.silent(&[&stale_observer]).await;
}

#[fukulow_test::test]
async fn description_validates_preserves_and_clears_without_noop_writes(pool: PgPool) {
    let f = DescriptionFixture::new(&pool).await;
    let org = organization(&pool).await;
    let owner = member(&pool, org, Uuid::new_v4(), "owner").await;
    let channel = create(&f.app, &owner, "Public", "public").await;
    let target = Target::new(org, &channel);
    let unauthorized_org = Target {
        org: organization(&pool).await,
        id: target.id,
    };
    let observer = f.observe(&owner).await;
    for input in [
        json!({"description":"🙂".repeat(251)}),
        json!({"description":"a\u{0}b"}),
        json!({"description":"a\rb"}),
        json!({"description":"a\tb"}),
        json!({"description":"a\u{85}b"}),
        json!({"description":null}),
        json!({"name":"Rename","description":"Mixed"}),
        json!({"archived":true,"description":"Mixed"}),
        json!({"description":"Extra","unknown":true}),
    ] {
        let before = target.row(&pool).await;
        for target in [target, unauthorized_org] {
            expect_error(
                f.edit(&owner, target, input.clone()).await,
                StatusCode::BAD_REQUEST,
                "invalid input",
            )
            .await;
        }
        assert_eq!(target.row(&pool).await, before);
        f.silent(&[&observer]).await;
    }
    drop(observer);
    let description = format!(" \ne\u{301}{} ", "🙂".repeat(245));
    assert_eq!(description.chars().count(), 250);
    for (before, after) in [("", description.as_str()), (description.as_str(), "")] {
        let observer = f.observe(&owner).await;
        let row = target.row(&pool).await;
        f.save(&owner, target, before).await;
        assert_eq!(target.row(&pool).await, row);
        f.silent(&[&observer]).await;
        drop(observer);
        f.control(&owner, target, after).await;
        let page = list(&f.app, &owner).await;
        assert_eq!(
            page["channels"][0]["description"],
            json!((!after.is_empty()).then_some(after))
        );
    }
    f.control(&owner, target, "Archived description").await;
    archive::patch(&f.app, &owner, &target.path(), json!({"archived":true})).await;
    let archive = request(
        &f.app,
        "GET",
        "/api/v1/channels?archived=true",
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(archive.status(), StatusCode::OK);
    assert_eq!(
        body(archive).await["channels"][0]["description"],
        "Archived description"
    );
    let positions: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM channel_log WHERE organization_id=$1 AND channel_id=$2",
    )
    .bind(org)
    .bind(target.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(positions, 0);
}

#[fukulow_test::test]
async fn description_storage_checks_reject_invalid_direct_sql(pool: PgPool) {
    let app = router(&pool).await;
    let org = organization(&pool).await;
    let owner = member(&pool, org, Uuid::new_v4(), "owner").await;
    let peer = Uuid::new_v4();
    member(&pool, org, peer, "member").await;
    let ordinary = Target::new(org, &create(&app, &owner, "Public", "public").await);
    let dm = request(
        &app,
        "POST",
        &format!("/api/v1/orgs/{org}/dms"),
        &owner,
        json!({"member_id":peer}),
    )
    .await;
    assert!(dm.status().is_success());
    let dm = Target::new(org, &body(dm).await);
    for (target, value, constraint) in [
        (ordinary, "".into(), "channels_description_length"),
        (ordinary, "🙂".repeat(251), "channels_description_length"),
        (dm, "A".into(), "channels_description_kind"),
    ] {
        let error =
            sqlx::query("UPDATE channels SET description=$3 WHERE organization_id=$1 AND id=$2")
                .bind(org)
                .bind(target.id)
                .bind(value)
                .execute(&pool)
                .await
                .unwrap_err();
        assert_eq!(
            error.as_database_error().unwrap().constraint(),
            Some(constraint)
        );
        assert_eq!(target.row(&pool).await.unwrap().2, None);
    }
    assert_eq!(
        sqlx::query("UPDATE channels SET description=$3 WHERE organization_id=$1 AND id=$2")
            .bind(org)
            .bind(ordinary.id)
            .bind("🙂".repeat(250))
            .execute(&pool)
            .await
            .unwrap()
            .rows_affected(),
        1
    );
}
