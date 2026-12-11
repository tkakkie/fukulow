use super::*;
use crate::{
    attachments::{DownloadLimits, Removal, expiry_rows, sweep},
    messages::attachment_message::delete_for_test,
    test_support::{Blocked, Count, poll_until, wait_blocked},
};
use axum::body::HttpBody;
use std::{
    future::poll_fn,
    sync::{Mutex, mpsc},
};
use tokio::{sync::mpsc as async_mpsc, time::timeout};

impl Fixture {
    async fn configure_downloads(&mut self, limits: DownloadLimits) {
        self.uploads = self.uploads.clone().with_download_limits(limits);
        let mut state = AppState::for_test(self.pools.app.clone()).await;
        state.attachment_uploads = Some(self.uploads.clone());
        self.app = crate::app(state, Default::default());
    }

    fn stall_blob_open(&mut self) -> (async_mpsc::UnboundedReceiver<()>, mpsc::Sender<()>) {
        let (started, starts) = async_mpsc::unbounded_channel();
        let (resume, gate) = mpsc::channel();
        let gate = Mutex::new(gate);
        self.uploads.store.stall_open_for_test(move || {
            let _ = started.send(());
            let _ = gate.lock().unwrap().recv();
        });
        (starts, resume)
    }

    fn start_download(
        &self,
        method: Method,
        id: Uuid,
        token: &str,
    ) -> tokio::task::JoinHandle<Response> {
        let app = self.app.clone();
        let request = download_request(method, self.org, id, token, &[]);
        tokio::spawn(async move { app.oneshot(request).await.unwrap() })
    }

    async fn get_after_slot_release(&self, id: Uuid, token: &str) -> Response {
        poll_until(Duration::from_secs(5), async || {
            let response = self.get(id, token, &[]).await;
            (response.status() != StatusCode::TOO_MANY_REQUESTS).then_some(response)
        })
        .await
        .unwrap()
    }
}

async fn limited(pool: PgPool) -> Fixture {
    let mut f = Fixture::new(pool, UploadLimits::default()).await;
    f.configure_downloads(DownloadLimits {
        member_concurrent: 1,
        process_concurrent: 2,
        class_b_monthly: 8,
        ..Default::default()
    })
    .await;
    f
}

#[fukulow_test::test]
async fn class_b_refuses_cap_and_unknown_usage_but_allows_304(pool: PgPool) {
    let f = limited(pool).await;
    let (id, _) = f.bound(f.channel, b"bytes".to_vec(), 1).await;
    let initial = f.get(id, &f.token, &[]).await;
    assert_eq!(initial.status(), StatusCode::OK);
    drop(initial);
    for (spent, unknown) in [(8, false), (0, true), (0, false)] {
        sqlx::query(
            "UPDATE public.attachment_usage
             SET usage_month = (extract(year FROM now() AT TIME ZONE 'UTC') * 12
                              + extract(month FROM now() AT TIME ZONE 'UTC'))::bigint,
                 spent=$1, resync_required=$2 WHERE counter='class_b'",
        )
        .bind(spent)
        .bind(unknown)
        .execute(&f.pools.admin)
        .await
        .unwrap();
        let conditional = f.get(id, &f.token, &[(header::IF_NONE_MATCH, "*")]).await;
        assert_eq!(conditional.status(), StatusCode::NOT_MODIFIED);
        let response = f.get(id, &f.token, &[]).await;
        if spent == 0 && !unknown {
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(to_bytes(response.into_body(), 16).await.unwrap(), "bytes");
        } else {
            assert_eq!(response.headers()[header::RETRY_AFTER], "1");
            assert!(!response.headers().contains_key(header::ETAG));
            denial(
                response,
                StatusCode::SERVICE_UNAVAILABLE,
                "attachment_storage_unavailable",
            )
            .await;
        }
        let stored_spent: i64 =
            sqlx::query_scalar("SELECT spent FROM public.attachment_usage WHERE counter='class_b'")
                .fetch_one(&f.pools.admin)
                .await
                .unwrap();
        assert_eq!(stored_spent, spent);
    }
}

#[fukulow_test::test]
async fn download_caps_release_after_disconnect_and_completed_body(pool: PgPool) {
    let f = limited(pool).await;
    let bytes = vec![6; 100_000];
    let (id, _) = f.bound(f.channel, bytes.clone(), 1).await;
    let other = member(&f.pools.admin, f.org, Uuid::new_v4(), "member").await;
    let third = member(&f.pools.admin, f.org, Uuid::new_v4(), "member").await;
    let owner = f.get(id, &f.token, &[]).await;
    assert_eq!(owner.status(), StatusCode::OK);
    let response = f.get(id, &f.token, &[]).await;
    assert_eq!(response.headers()[header::RETRY_AFTER], "1");
    denial(response, StatusCode::TOO_MANY_REQUESTS, "download_capacity").await;
    let second = f.get(id, &other, &[]).await;
    assert_eq!(second.status(), StatusCode::OK);
    denial(
        f.get(id, &third, &[]).await,
        StatusCode::TOO_MANY_REQUESTS,
        "download_capacity",
    )
    .await;

    let mut owner = owner.into_body();
    let first = poll_fn(|cx| std::pin::Pin::new(&mut owner).poll_frame(cx))
        .await
        .unwrap()
        .unwrap();
    assert!(first.into_data().unwrap().len() < bytes.len());
    drop(owner);
    let complete = f.get_after_slot_release(id, &f.token).await;
    assert_eq!(complete.status(), StatusCode::OK);
    assert_eq!(
        to_bytes(complete.into_body(), bytes.len())
            .await
            .unwrap()
            .as_ref(),
        &bytes
    );
    assert_eq!(
        f.get_after_slot_release(id, &third).await.status(),
        StatusCode::OK
    );
    drop(second);
}

#[fukulow_test::test]
async fn missing_or_mismatched_blob_releases_the_download_slot(pool: PgPool) {
    let f = limited(pool).await;
    let (broken, _) = f.bound(f.channel, vec![1, 2, 3], 1).await;
    let (valid, _) = f.bound(f.channel, vec![4], 2).await;
    std::fs::remove_file(f.object(broken)).unwrap();
    for wrong_size in [false, true] {
        if wrong_size {
            std::fs::write(f.object(broken), [1]).unwrap();
        }
        let response = f.get(broken, &f.token, &[]).await;
        assert!(!response.headers().contains_key(header::ETAG));
        denial(
            response,
            StatusCode::SERVICE_UNAVAILABLE,
            "attachment_storage_unavailable",
        )
        .await;
        let response = f.get(valid, &f.token, &[]).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            to_bytes(response.into_body(), 16).await.unwrap().as_ref(),
            &[4]
        );
    }
}

#[fukulow_test::test]
async fn stalled_blob_opens_keep_slots_after_timeout_and_cancel(pool: PgPool) {
    let mut f = Fixture::new(pool, UploadLimits::default()).await;
    let (id, _) = f.bound(f.channel, b"bytes".to_vec(), 1).await;
    let other = member(&f.pools.admin, f.org, Uuid::new_v4(), "member").await;
    let third = member(&f.pools.admin, f.org, Uuid::new_v4(), "member").await;
    let (mut starts, resume) = f.stall_blob_open();
    f.configure_downloads(DownloadLimits {
        member_concurrent: 1,
        process_concurrent: 2,
        deadline_seconds: 2,
        ..Default::default()
    })
    .await;

    let timed = f.start_download(Method::GET, id, &f.token);
    let cancelled = f.start_download(Method::HEAD, id, &other);
    for _ in 0..2 {
        assert_eq!(
            timeout(Duration::from_secs(5), starts.recv())
                .await
                .unwrap(),
            Some(())
        );
    }
    cancelled.abort();
    assert!(cancelled.await.unwrap_err().is_cancelled());
    denial(
        timed.await.unwrap(),
        StatusCode::SERVICE_UNAVAILABLE,
        "attachment_storage_unavailable",
    )
    .await;
    for token in [&f.token, &other, &third] {
        denial(
            f.get(id, token, &[]).await,
            StatusCode::TOO_MANY_REQUESTS,
            "download_capacity",
        )
        .await;
    }
    assert!(starts.try_recv().is_err());

    drop(resume);
    let response = f.get_after_slot_release(id, &f.token).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(to_bytes(response.into_body(), 16).await.unwrap(), "bytes");
}

#[fukulow_test::test]
async fn delete_committed_during_blob_open_hides_get_and_head_before_handoff(pool: PgPool) {
    let mut f = Fixture::new(pool, UploadLimits::default()).await;
    let (mut starts, resume) = f.stall_blob_open();
    f.configure_downloads(DownloadLimits::default()).await;
    for (seq, method) in [(1, Method::GET), (2, Method::HEAD)] {
        let (id, message) = f.bound(f.channel, b"bytes".to_vec(), seq).await;
        let head = method == Method::HEAD;
        let pending = f.start_download(method.clone(), id, &f.token);
        assert_eq!(
            timeout(Duration::from_secs(5), starts.recv())
                .await
                .unwrap(),
            Some(())
        );
        timeout(
            Duration::from_secs(5),
            delete_for_test(&f.pools.admin, f.org, message),
        )
        .await
        .unwrap();
        resume.send(()).unwrap();

        let response = timeout(Duration::from_secs(5), pending)
            .await
            .unwrap()
            .unwrap();
        let missing = f
            .call(download_request(
                method,
                f.org,
                Uuid::new_v4(),
                &f.token,
                &[],
            ))
            .await;
        assert_eq!(response.headers(), missing.headers());
        assert_hidden(response, head).await;
    }
}

#[fukulow_test::test]
async fn get_and_head_wait_for_in_flight_delete_before_handoff(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    for (seq, method) in [(1, Method::GET), (2, Method::HEAD)] {
        let (id, message) = f.bound(f.channel, b"bytes".to_vec(), seq).await;
        let head = method == Method::HEAD;
        let mut deleting = f.pools.admin.begin().await.unwrap();
        delete_for_test(&mut *deleting, f.org, message).await;
        let pending = f.start_download(method, id, &f.token);
        wait_blocked(
            &f.pools.admin,
            Blocked::LockQuery("SELECT true FROM public.messages%NOT deleted FOR SHARE"),
            Count::Exactly(1),
            Duration::from_secs(5),
        )
        .await;
        deleting.commit().await.unwrap();
        assert_hidden(pending.await.unwrap(), head).await;
    }
}

#[fukulow_test::test]
async fn failed_handoff_commit_never_returns_attachment_bytes(pool: PgPool) {
    let f = limited(pool).await;
    let (id, _) = f.bound(f.channel, b"bytes".to_vec(), 1).await;
    sqlx::raw_sql(
        "CREATE TABLE public.test_download_commit (id integer);
         CREATE FUNCTION public.queue_test_download_commit() RETURNS boolean
         LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
         BEGIN
             IF current_setting('transaction_read_only') = 'off' THEN
                 INSERT INTO public.test_download_commit VALUES (1);
             END IF;
             RETURN true;
         END $$;
         CREATE FUNCTION public.reject_test_download_commit() RETURNS trigger
         LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test COMMIT failure'; END $$;
         CREATE CONSTRAINT TRIGGER reject_download_commit
             AFTER INSERT ON public.test_download_commit DEFERRABLE INITIALLY DEFERRED
             FOR EACH ROW EXECUTE FUNCTION public.reject_test_download_commit();
         CREATE POLICY test_download_commit ON public.attachments AS RESTRICTIVE
             FOR SELECT USING (public.queue_test_download_commit());",
    )
    .execute(&f.pools.admin)
    .await
    .unwrap();

    let response = f.get(id, &f.token, &[]).await;
    assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert!(!response.headers().contains_key(header::ETAG));
    denial(
        response,
        StatusCode::INTERNAL_SERVER_ERROR,
        "internal error",
    )
    .await;
}

#[fukulow_test::test]
async fn postgres_transaction_timeout_returns_unavailable_before_download_deadline(pool: PgPool) {
    let f = limited(pool).await;
    let (id, _) = f.bound(f.channel, b"bytes".to_vec(), 1).await;
    sqlx::raw_sql(
        "CREATE FUNCTION public.expire_test_download_transaction() RETURNS boolean
         LANGUAGE plpgsql AS $$
         BEGIN
             IF current_setting('transaction_read_only') = 'off' THEN
                 PERFORM set_config('transaction_timeout', '0', true);
                 PERFORM set_config('transaction_timeout', '50ms', true);
                 PERFORM pg_sleep(30);
             END IF;
             RETURN true;
         END $$;
         CREATE POLICY test_download_timeout ON public.attachments AS RESTRICTIVE
             FOR SELECT USING (public.expire_test_download_transaction());",
    )
    .execute(&f.pools.admin)
    .await
    .unwrap();

    let response = timeout(Duration::from_secs(5), f.get(id, &f.token, &[]))
        .await
        .unwrap();
    assert_download_unavailable(response).await;
}

#[fukulow_test::test]
async fn postgres_query_cancel_returns_unavailable_before_download_deadline(pool: PgPool) {
    let f = limited(pool).await;
    let (id, message) = f.bound(f.channel, b"bytes".to_vec(), 1).await;
    let mut deleting = f.pools.admin.begin().await.unwrap();
    delete_for_test(&mut *deleting, f.org, message).await;

    let pending = f.start_download(Method::GET, id, &f.token);
    let blocked = "SELECT true FROM public.messages%NOT deleted FOR SHARE";
    wait_blocked(
        &f.pools.admin,
        Blocked::LockQuery(blocked),
        Count::Exactly(1),
        Duration::from_secs(5),
    )
    .await;
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT pg_cancel_backend(pid) FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE $1",
        )
        .bind(blocked)
        .fetch_one(&f.pools.admin)
        .await
        .unwrap()
    );

    let response = timeout(Duration::from_secs(5), pending)
        .await
        .unwrap()
        .unwrap();
    assert_download_unavailable(response).await;
}

async fn assert_download_unavailable(response: Response) {
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(response.headers()[header::RETRY_AFTER], "1");
    assert!(!response.headers().contains_key(header::ETAG));
    denial(
        response,
        StatusCode::SERVICE_UNAVAILABLE,
        "attachment_storage_unavailable",
    )
    .await;
}

#[fukulow_test::test]
async fn get_and_head_release_download_slot_when_handoff_expires(pool: PgPool) {
    let mut f = Fixture::new(pool, UploadLimits::default()).await;
    f.configure_downloads(DownloadLimits {
        member_concurrent: 1,
        process_concurrent: 1,
        deadline_seconds: 2,
        ..Default::default()
    })
    .await;
    let (other, _) = f.bound(f.channel, b"other".to_vec(), 1).await;
    let blocked = Blocked::LockQuery("SELECT true FROM public.messages%NOT deleted FOR SHARE");
    for (seq, method) in [(2, Method::GET), (3, Method::HEAD)] {
        let (id, message) = f.bound(f.channel, b"bytes".to_vec(), seq).await;
        let head = method == Method::HEAD;
        let mut deleting = f.pools.admin.begin().await.unwrap();
        delete_for_test(&mut *deleting, f.org, message).await;
        let pending = f.start_download(method, id, &f.token);
        wait_blocked(
            &f.pools.admin,
            blocked,
            Count::Exactly(1),
            Duration::from_secs(5),
        )
        .await;

        let response = timeout(Duration::from_secs(4), pending)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(response.headers()[header::RETRY_AFTER], "1");
        assert!(!response.headers().contains_key(header::ETAG));
        if head {
            assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
            assert!(
                to_bytes(response.into_body(), 1024)
                    .await
                    .unwrap()
                    .is_empty()
            );
        } else {
            denial(
                response,
                StatusCode::SERVICE_UNAVAILABLE,
                "attachment_storage_unavailable",
            )
            .await;
        }
        let next = f.get(other, &f.token, &[]).await;
        assert_eq!(next.status(), StatusCode::OK);
        assert_eq!(to_bytes(next.into_body(), 16).await.unwrap(), "other");
        wait_blocked(
            &f.pools.admin,
            blocked,
            Count::Exactly(0),
            Duration::from_secs(2),
        )
        .await;
        deleting.commit().await.unwrap();
    }
}

#[fukulow_test::test]
async fn matching_validator_times_out_waiting_for_message_lock(pool: PgPool) {
    assert_metadata_only_handoff_times_out(pool, (header::IF_NONE_MATCH, "*")).await;
}

#[fukulow_test::test]
async fn unsatisfiable_range_times_out_waiting_for_message_lock(pool: PgPool) {
    assert_metadata_only_handoff_times_out(pool, (header::RANGE, "bytes=5-")).await;
}

async fn assert_metadata_only_handoff_times_out(pool: PgPool, condition: (HeaderName, &str)) {
    let mut f = Fixture::new(pool, UploadLimits::default()).await;
    let (id, message) = f.bound(f.channel, b"bytes".to_vec(), 1).await;
    let (mut opens, _resume) = f.stall_blob_open();
    f.configure_downloads(DownloadLimits {
        deadline_seconds: 2,
        ..Default::default()
    })
    .await;

    let mut deleting = f.pools.admin.begin().await.unwrap();
    delete_for_test(&mut *deleting, f.org, message).await;
    // Reaching the Message lock while even ledger reads are blocked proves the
    // request skipped the Class B check as well as any reservation.
    sqlx::query("LOCK TABLE public.attachment_usage IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *deleting)
        .await
        .unwrap();
    let app = f.app.clone();
    let request = download_request(Method::GET, f.org, id, &f.token, &[condition]);
    let pending = tokio::spawn(async move { app.oneshot(request).await.unwrap() });
    wait_blocked(
        &f.pools.admin,
        Blocked::LockQuery("SELECT true FROM public.messages%NOT deleted FOR SHARE"),
        Count::Exactly(1),
        Duration::from_secs(5),
    )
    .await;

    let response = timeout(Duration::from_secs(4), pending)
        .await
        .expect("download did not return while Delete held the Message lock")
        .unwrap();
    assert!(!response.headers().contains_key(header::CONTENT_RANGE));
    assert_download_unavailable(response).await;
    poll_until(Duration::from_secs(2), async || {
        let has_transaction: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE datname = current_database()
                            AND usename = $1 AND xact_start IS NOT NULL)",
        )
        .bind(f.pools.app.connect_options().get_username())
        .fetch_one(&f.pools.admin)
        .await
        .unwrap();
        (!has_transaction).then_some(())
    })
    .await
    .expect("timed-out handoff left an open transaction");
    assert_eq!(
        opens.try_recv(),
        Err(async_mpsc::error::TryRecvError::Empty)
    );
    deleting.rollback().await.unwrap();
}

#[fukulow_test::test]
async fn expiry_cannot_remove_bound_blob_and_started_stream_survives_delete(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    let bytes = vec![6; 100_000];
    let (id, message) = f.bound(f.channel, bytes.clone(), 1).await;
    let open = f.get(id, &f.token, &[]).await;
    assert_eq!(open.status(), StatusCode::OK);
    assert!(
        !expiry_rows::permit_removal(&f.pools.app, f.key(id), Removal::Expired)
            .await
            .unwrap()
    );

    let expired = f.upload_bytes(f.channel, vec![6]).await;
    f.expire(expired, 1).await;
    assert!(
        expiry_rows::permit_removal(&f.pools.app, f.key(expired), Removal::Expired)
            .await
            .unwrap()
    );
    assert!(
        !bind_for_test(&f.pools.app, f.key(expired), message)
            .await
            .unwrap()
    );

    delete_for_test(&f.pools.admin, f.org, message).await;
    sweep::sweep(&f.uploads, &f.pools.app, &mut Default::default())
        .await
        .unwrap();
    assert_hidden(f.get(id, &f.token, &[]).await, false).await;
    assert_hidden(f.get(expired, &f.token, &[]).await, false).await;
    assert!(f.object(id).exists());
    assert!(!f.object(expired).exists());
    assert_eq!(
        to_bytes(open.into_body(), bytes.len())
            .await
            .unwrap()
            .as_ref(),
        &bytes
    );
}

#[fukulow_test::test]
async fn attachment_binding_requires_message_in_same_organization_and_channel(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    let id = f.upload_bytes(f.channel, vec![6]).await;
    let other_channel = f.private_channel().await;
    let same_org = insert_for_test(&f.pools.admin, f.org, other_channel, f.owner, 1).await;
    let foreign_org = organization(&f.pools.admin).await;
    member(&f.pools.admin, foreign_org, f.owner, "owner").await;
    let foreign_channel = channel(&f.pools.admin, foreign_org, "public", "Foreign").await;
    let foreign = insert_for_test(&f.pools.admin, foreign_org, foreign_channel, f.owner, 1).await;
    for message in [same_org, foreign] {
        let error = bind_for_test(&f.pools.app, f.key(id), message)
            .await
            .unwrap_err();
        assert_eq!(
            error.as_database_error().unwrap().constraint(),
            Some("attachment_bound_message")
        );
        assert_hidden(f.get(id, &f.token, &[]).await, false).await;
    }
    let message = insert_for_test(&f.pools.admin, f.org, f.channel, f.owner, 1).await;
    assert!(
        bind_for_test(&f.pools.app, f.key(id), message)
            .await
            .unwrap()
    );
    assert_eq!(f.get(id, &f.token, &[]).await.status(), StatusCode::OK);
}
