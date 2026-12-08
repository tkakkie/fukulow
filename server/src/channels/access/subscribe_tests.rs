use super::*;

fn assert_empty(access: &AccessChanges) {
    let entries = lock_ignoring_poison(&access.entries);
    assert!(entries.entries.is_empty());
    assert!(entries.by_channel.is_empty());
    assert!(entries.by_member.is_empty());
}

#[fukulow_test::test]
async fn subscribe_drops_registration_on_none_and_read_error(pool: sqlx::PgPool) {
    let access = AccessChanges::default();
    let org = Uuid::new_v4();
    let member = (Uuid::new_v4(), 0);
    let channel = Uuid::new_v4();
    assert!(
        access
            .subscribe(&pool, org, member, channel)
            .await
            .unwrap()
            .is_none()
    );
    assert_empty(&access);

    pool.close().await;
    assert!(matches!(
        access.subscribe(&pool, org, member, channel).await,
        Err(sqlx::Error::PoolClosed)
    ));
    assert_empty(&access);
}

#[fukulow_test::test]
async fn subscribe_drops_registration_when_cancelled_before_or_after_read(pool: sqlx::PgPool) {
    let access = AccessChanges::default();
    let org = Uuid::new_v4();
    let member = (Uuid::new_v4(), 0);
    let channel = Uuid::new_v4();
    for gates in [
        &access.subscribe_hooks.before_read,
        &access.subscribe_hooks.after_read,
    ] {
        let gate = gates.register(channel);
        let subscribing = {
            let access = access.clone();
            let pool = pool.clone();
            tokio::spawn(async move { access.subscribe(&pool, org, member, channel).await })
        };
        gate.entered().await;
        {
            let entries = lock_ignoring_poison(&access.entries);
            assert_eq!(entries.entries.len(), 1);
            assert_eq!(entries.by_channel[&(org, channel)].len(), 1);
            assert_eq!(entries.by_member[&(org, member.0)].len(), 1);
        }
        subscribing.abort();
        assert!(matches!(subscribing.await, Err(error) if error.is_cancelled()));
        assert_empty(&access);
    }
}
