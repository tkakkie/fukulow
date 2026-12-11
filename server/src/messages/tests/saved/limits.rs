use super::*;

// Bulk rows exercise the Saved Message cap without send admission or unrelated event writes.
pub(super) async fn bulk(
    f: &Fixture,
    owner: Uuid,
    channel: Uuid,
    total: i64,
    saved: i64,
) -> Vec<Uuid> {
    sqlx::query_scalar(
        "WITH made AS (
            INSERT INTO messages (organization_id,id,channel_id,seq,sender,client_message_id,body)
            SELECT $1, gen_random_uuid(), $3, n, $4, gen_random_uuid(), 'bulk fixture'
            FROM generate_series(10000::bigint, 9999+$5::bigint) n RETURNING id, seq
         ), saved AS (
            INSERT INTO saved_messages (organization_id,member_id,channel_id,message_id,saved_at)
            SELECT $1,$2,$3,id,'2026-12-10T00:00:00Z'::timestamptz FROM made
            WHERE seq < 10000+$6::bigint
         ) SELECT id FROM made ORDER BY seq",
    )
    .bind(f.org)
    .bind(owner)
    .bind(channel)
    .bind(f.author)
    .bind(total)
    .bind(saved)
    .fetch_all(&f.pools.admin)
    .await
    .unwrap()
}

#[fukulow_test::test]
async fn cap_serializes_puts_and_prunes_tombstones(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let original = f.post(f.public, "will be deleted").await;
    f.save(&f.token, f.public, id(&original)).await;
    let original_page = f.view(&f.token, &[id(&original)], 0).await;
    let messages = bulk(&f, f.author, f.public, 1001, 998).await;
    let put = |id| {
        let app = f.app.clone();
        let token = f.token.clone();
        let path = f.target(f.public, id);
        async move { call(&app, "PUT", &path, &token).await }
    };
    let (a, b) = tokio::join!(put(messages[998]), put(messages[999]));
    let loser = if a.status() == StatusCode::NO_CONTENT {
        no_content(a).await;
        error(b, StatusCode::CONFLICT, "saved_message_limit").await;
        messages[999]
    } else {
        error(a, StatusCode::CONFLICT, "saved_message_limit").await;
        no_content(b).await;
        messages[998]
    };
    let capped = f.rows(f.author).await;
    assert_eq!(capped.len(), 1000);
    assert!(!capped.contains(&loser));
    f.deny_save(
        f.author,
        &f.token,
        f.public,
        messages[1000],
        StatusCode::CONFLICT,
        "saved_message_limit",
    )
    .await;

    let (outsider, outsider_token) = f.member("member").await;
    let private = f.channel(true).await;
    f.grant(private, outsider).await;
    let private_message = id(&f.post(private, "private cap precedence").await);
    f.save(&outsider_token, private, private_message).await;
    f.revoke(private, f.author).await;
    f.deny_save(
        f.author,
        &f.token,
        private,
        private_message,
        StatusCode::NOT_FOUND,
        "channel not found",
    )
    .await;
    f.grant(private, f.author).await;
    f.deny_save(
        f.author,
        &f.token,
        private,
        private_message,
        StatusCode::CONFLICT,
        "saved_message_limit",
    )
    .await;

    f.save(&f.token, f.public, id(&original)).await;
    let page = f.page(&f.token, "").await;
    let repeated = page["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| id(&item["message"]) == id(&original))
        .unwrap();
    assert_eq!(repeated["saved_at"], original_page["items"][0]["saved_at"]);
    assert_eq!(f.rows(f.author).await, capped);

    f.mutate(
        f.public,
        id(&original),
        "delete",
        json!({"operation_id":Uuid::new_v4(), "expected_version":original["version"]}),
    )
    .await;
    assert_eq!(f.page(&f.token, "").await["unavailable_count"], 1);
    f.deny_save(
        f.author,
        &f.token,
        f.public,
        id(&original),
        StatusCode::CONFLICT,
        "message_deleted",
    )
    .await;
    f.save(&f.token, f.public, loser).await;
    let rows = f.rows(f.author).await;
    assert_eq!(rows.len(), 1000);
    assert!(rows.contains(&loser));
    assert!(!rows.contains(&id(&original)));
    f.unsave(&f.token, f.public, messages[0]).await;
    f.save(&f.token, f.public, messages[0]).await;
    let page = f.page(&f.token, "").await;
    assert_eq!(items(&page)[0], messages[0]);
    assert_ne!(page["items"][0]["saved_at"], "2026-12-10T00:00:00.000000Z");
}

#[fukulow_test::test]
async fn saved_cap_counts_hidden_rows_until_clear(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let (actor, token) = f.member("member").await;
    let private = f.channel(true).await;
    let hidden = id(&f.post(private, "cap includes hidden").await);
    let messages = bulk(&f, actor, f.public, 1000, 999).await;
    f.grant(private, actor).await;
    f.save(&token, private, hidden).await;
    f.revoke(private, actor).await;
    let page = f.page(&token, "").await;
    assert_eq!(page["unavailable_count"], 1);
    assert_eq!(items(&page).len(), 50);
    let ids = ok(call(&f.app, "GET", &f.personal("/ids"), &token).await).await;
    assert_eq!(ids["unavailable_count"], 1);
    assert_eq!(ids["message_ids"].as_array().unwrap().len(), 999);
    f.deny_save(
        actor,
        &token,
        f.public,
        messages[999],
        StatusCode::CONFLICT,
        "saved_message_limit",
    )
    .await;
    f.clear(&token, 1).await;
    f.save(&token, f.public, messages[999]).await;
    assert_eq!(f.rows(actor).await.len(), 1000);
}

#[fukulow_test::test]
async fn pages_order_ties_and_bind_owner(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let private = f.channel(true).await;
    let hidden = id(&f.post(private, "will disappear after first page").await);
    let mut tied = bulk(&f, f.author, f.public, 102, 102).await;
    tied.sort_unstable_by(|a, b| b.cmp(a));
    f.save(&f.token, private, hidden).await;
    let first = f.page(&f.token, "").await;
    assert_eq!(items(&first), [&[hidden], &tied[..49]].concat());
    let cursor = first["next_cursor"].as_str().unwrap();
    f.revoke(private, f.author).await;
    let second = f.page(&f.token, &format!("?cursor={cursor}")).await;
    assert_eq!(second["unavailable_count"], 1);
    assert_eq!(items(&second), tied[49..99]);
    let third = f
        .page(
            &f.token,
            &format!("?cursor={}", second["next_cursor"].as_str().unwrap()),
        )
        .await;
    assert_eq!(items(&third), tied[99..]);
    assert_eq!(third["next_cursor"], Value::Null);

    let (_, other) = f.member("admin").await;
    let foreign = organization(&f.pools.admin).await;
    // Use the same Member id in the second Organization to independently test the Organization binding.
    sqlx::query("INSERT INTO users (organization_id,id,account_id,name,role) SELECT $2,id,account_id,name,role FROM users WHERE organization_id=$1 AND id=$3")
        .bind(f.org).bind(foreign).bind(f.author).execute(&f.pools.admin).await.unwrap();
    let mut tampered = cursor.to_owned();
    let byte = if cursor.starts_with('0') { "1" } else { "0" };
    tampered.replace_range(..1, byte);
    for (token, path) in [
        (other.as_str(), f.personal(&format!("?cursor={cursor}"))),
        (
            f.token.as_str(),
            personal(foreign, &format!("?cursor={cursor}")),
        ),
        (&f.token, f.personal(&format!("?cursor={tampered}"))),
        (&f.token, f.personal("?cursor=bogus")),
        (&f.token, f.personal("?cursor=")),
        (
            &f.token,
            f.personal(&format!("?cursor={cursor}&cursor={cursor}")),
        ),
    ] {
        error(
            call(&f.app, "GET", &path, token).await,
            StatusCode::BAD_REQUEST,
            "invalid input",
        )
        .await;
    }
    f.view(&other, &[], 0).await;
    assert_eq!(
        ok(call(&f.app, "GET", &personal(foreign, "/ids"), &f.token).await).await["message_ids"],
        json!([])
    );
    assert_eq!(
        items(&f.page(&f.token, &format!("?cursor={cursor}")).await),
        tied[49..99]
    );
}
