use super::*;

#[fukulow_test::test]
async fn repair_counts_each_kind_and_preserves_unchanged_rows(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let message = f.post(f.channel, "ababa").await;
    let clean = f.rows().await;
    f.extra(&message, "zz").await;
    f.remove(&message, "ab").await;
    let damaged = f.rows().await;
    assert_eq!(
        verify(&f.pools.app, f.org).await,
        Ok(Report {
            messages_scanned: 1,
            messages_affected: 1,
            extra: 1,
            missing: 1,
            ..Default::default()
        })
    );
    assert_eq!(f.rows().await, damaged);
    assert_eq!(
        fixed(&f.pools.app, f.org).await,
        Changes {
            messages: 1,
            removed: 1,
            inserted: 1
        }
    );
    let repaired = f.rows().await;
    assert_eq!(clean[1..], repaired[1..]);
    assert_eq!(fixed(&f.pools.app, f.org).await, Changes::default());
    assert_eq!(f.rows().await, repaired);
}

#[fukulow_test::test]
async fn repair_each_independent_kind_and_mixed_damage(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let live = f.post(f.channel, "ababa").await;
    let dead = f.post(f.channel, "zq").await;
    assert_eq!(f.delete(&dead).await, StatusCode::OK);
    let original = f.rows().await;

    for (extra_count, missing, wrong, deleted) in [
        (1, 0, 0, 0),
        (0, 1, 0, 0),
        (0, 0, 0, 1),
        (1, 1, 1, 0),
        (2, 2, 1, 1),
    ] {
        let wrong_date = wrong != 0;
        if extra_count > wrong {
            f.extra(&live, "zz").await;
        }
        if missing > wrong {
            f.remove(&live, "ba").await;
        }
        if wrong_date {
            sqlx::query(
                "UPDATE message_search_terms SET created_at='infinity'
                WHERE organization_id=$1 AND message_id=$2 AND term='ab'",
            )
            .bind(f.org)
            .bind(id(&live))
            .execute(&f.pools.admin)
            .await
            .unwrap();
        }
        if deleted != 0 {
            f.extra(&dead, "zq").await;
        }
        let damaged = f.rows().await;
        assert_eq!(
            verify(&f.pools.app, f.org).await,
            Ok(Report {
                messages_scanned: 2,
                messages_affected: u64::from(extra_count != 0 || missing != 0) + deleted,
                extra: extra_count,
                missing,
                wrong_created_at: wrong,
                left_after_delete: deleted,
            })
        );
        assert_eq!(f.rows().await, damaged);
        let other_tables = other_tables(&f.pools.admin).await;
        let changes = fixed(&f.pools.app, f.org).await;
        assert_eq!(
            (changes.removed, changes.inserted),
            (extra_count + deleted, missing)
        );
        assert_eq!(other_tables, self::other_tables(&f.pools.admin).await);
        let repaired = f.rows().await;
        assert!(
            repaired
                .iter()
                .zip(&original)
                .all(|(row, old)| (&row.0, &row.1, &row.2, &row.3)
                    == (&old.0, &old.1, &old.2, &old.3))
        );
        assert_eq!(repaired.len(), original.len());
        assert_eq!(fixed(&f.pools.app, f.org).await, Changes::default());
        assert_eq!(repaired, f.rows().await);
    }
    let response = request(
        &f.app,
        "GET",
        &format!("/api/v1/orgs/{}/search?q=zq", f.org),
        &f.token,
        Value::Null,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(body(response).await["hits"], json!([]));
}

async fn other_tables(pool: &PgPool) -> Vec<Option<Value>> {
    let tables: Vec<String> = sqlx::query_scalar(
        "SELECT quote_ident(table_name) FROM information_schema.tables
         WHERE table_schema='public' AND table_type='BASE TABLE'
           AND table_name<>'message_search_terms' ORDER BY table_name",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    let mut values = Vec::new();
    for table in tables {
        values.push(
            sqlx::query_scalar(&format!(
                "SELECT jsonb_agg(jsonb_build_array(to_jsonb(t), xmin::text) ORDER BY to_jsonb(t))
             FROM public.{table} t"
            ))
            .fetch_one(pool)
            .await
            .unwrap(),
        );
    }
    values
}

#[fukulow_test::test]
async fn repair_both_edit_inconsistencies(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let removed = f.post(f.channel, "abc").await;
    f.remove(&removed, "ab").await;
    assert_eq!(
        f.edit(&removed, "xyz").await,
        StatusCode::INTERNAL_SERVER_ERROR
    );
    fixed(&f.pools.app, f.org).await;
    assert_eq!(f.edit(&removed, "xyz").await, StatusCode::OK);

    let added = f.post(f.channel, "abc").await;
    f.extra(&added, "xy").await;
    assert_eq!(
        f.edit(&added, "xyz").await,
        StatusCode::INTERNAL_SERVER_ERROR
    );
    fixed(&f.pools.app, f.org).await;
    assert_eq!(f.edit(&added, "xyz").await, StatusCode::OK);
    assert!(verify(&f.pools.app, f.org).await.unwrap().consistent());
}

#[fukulow_test::test]
async fn repair_keeps_organizations_byte_identical_under_rls_and_bypass(pool: PgPool) {
    let a = Fixture::new(pool).await;
    let b = organization(&a.pools.admin).await;
    let author = Uuid::new_v4();
    member(&a.pools.admin, b, author).await;
    channel(&a.pools.admin, b, a.channel, author, false).await;
    let m = a.post(a.channel, "ababa").await;
    sqlx::query(
        "INSERT INTO messages (organization_id,id,channel_id,sender,client_message_id,
        body,seq,created_at) SELECT $2,id,channel_id,$3,client_message_id,body,seq,created_at
        FROM messages WHERE organization_id=$1 AND id=$4",
    )
    .bind(a.org)
    .bind(b)
    .bind(author)
    .bind(id(&m))
    .execute(&a.pools.admin)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO message_search_terms
        SELECT $2,channel_id,term,created_at,message_id FROM message_search_terms
        WHERE organization_id=$1",
    )
    .bind(a.org)
    .bind(b)
    .execute(&a.pools.admin)
    .await
    .unwrap();
    for pool in [&a.pools.app, &a.pools.admin] {
        for org in [a.org, b] {
            extra(&a.pools.admin, org, id(&m), "zz").await;
            sqlx::query("DELETE FROM message_search_terms WHERE organization_id=$1 AND term='ab'")
                .bind(org)
                .execute(&a.pools.admin)
                .await
                .unwrap();
        }
        for (target, other) in [(a.org, b), (b, a.org)] {
            let before = rows(&a.pools.admin, other).await;
            assert_eq!(
                verify(pool, target).await,
                Ok(Report {
                    messages_scanned: 1,
                    messages_affected: 1,
                    extra: 1,
                    missing: 1,
                    ..Default::default()
                })
            );
            fixed(pool, target).await;
            assert_eq!(rows(&a.pools.admin, other).await, before);
        }
        assert_eq!(
            verify(pool, Uuid::new_v4()).await,
            Err(Failure::UnknownOrganization)
        );
        assert_eq!(
            repair(pool, Uuid::new_v4()).await,
            Err(Failure::UnknownOrganization)
        );
    }
}

#[fukulow_test::test]
async fn repair_matches_regeneration_across_pages_and_channel_kinds(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let dm = f.dm().await;
    let expanded = f.post(dm, &"ﷺ".repeat(64)).await;
    let no_terms = f.post(dm, "界").await;
    f.extra(&expanded, "zz").await;
    f.extra(&no_terms, "zz").await;
    let archived = f.post(f.channel, "Ｆｏｏ Straße ﬁ\u{34f}ßか\u{3099}").await;
    let text: String = (0x20000..0x20000 + 4_000)
        .map(|n| char::from_u32(n).unwrap())
        .collect();
    let long = f.post(f.channel, &text).await;
    sqlx::query("UPDATE channels SET archived_at=now() WHERE organization_id=$1 AND id=$2")
        .bind(f.org)
        .bind(f.channel)
        .execute(&f.pools.admin)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO messages (organization_id,id,channel_id,sender,client_message_id,body,seq)
        SELECT organization_id,gen_random_uuid(),channel_id,sender,gen_random_uuid(),
               repeat((ARRAY['Ab','が','ßſ','ＦＯＯ','ﷺ','界'])[1+(n%6)], 1+(n*31%41)), n+2
        FROM messages CROSS JOIN generate_series(1,33) AS n
        WHERE organization_id=$1 AND id=$2",
    )
    .bind(f.org)
    .bind(id(&archived))
    .execute(&f.pools.admin)
    .await
    .unwrap();
    sqlx::query("DELETE FROM message_search_terms WHERE organization_id=$1 AND message_id=$2")
        .bind(f.org)
        .bind(id(&long))
        .execute(&f.pools.admin)
        .await
        .unwrap();
    // Exact keyset boundaries with one term, one Channel, varied timestamps.
    sqlx::query(
        "INSERT INTO message_search_terms
        SELECT organization_id,channel_id,'zz',created_at - n * interval '1s',id
        FROM messages CROSS JOIN generate_series(1,4097) AS n
        WHERE organization_id=$1 AND id=$2",
    )
    .bind(f.org)
    .bind(id(&long))
    .execute(&f.pools.admin)
    .await
    .unwrap();

    let report = verify(&f.pools.app, f.org).await.unwrap();
    assert_eq!(report.messages_scanned, 37);
    assert_eq!(report.extra, 4099);
    assert_eq!(report.wrong_created_at, 4097);
    assert!(report.missing > 7997);
    let changes = fixed(&f.pools.app, f.org).await;
    assert_eq!(changes.removed, report.extra);
    assert_eq!(changes.inserted, report.missing);
    let regeneration: Vec<(Uuid, Uuid, String, String)> = sqlx::query_as(
        "SELECT channel_id,id,term,created_at::text FROM messages
         CROSS JOIN LATERAL public.fukulow_search_terms(body) term
         WHERE organization_id=$1 AND NOT deleted ORDER BY channel_id,id,term COLLATE \"C\",created_at::text")
        .bind(f.org).fetch_all(&f.pools.admin).await.unwrap();
    assert_eq!(
        f.rows()
            .await
            .into_iter()
            .map(|(c, m, k, t, _)| (c, m, k, t))
            .collect::<Vec<_>>(),
        regeneration
    );
}

#[fukulow_test::test]
async fn search_term_walk_uses_lookup_key_for_all_ranges(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let seed = f.post(f.channel, "ababa").await;
    sqlx::query(
        "INSERT INTO message_search_terms
        SELECT organization_id,channel_id,'ab',created_at - n * interval '1s',id
        FROM messages CROSS JOIN generate_series(1,512) n WHERE organization_id=$1 AND id=$2",
    )
    .bind(f.org)
    .bind(id(&seed))
    .execute(&f.pools.admin)
    .await
    .unwrap();
    let mut tx = storage::snapshot(&f.pools.app, f.org).await.unwrap();
    let plan: Vec<String> = sqlx::query_scalar(&format!(
        "EXPLAIN (ANALYZE, VERBOSE, COSTS OFF, TIMING OFF, SUMMARY OFF) {}",
        storage::WALK
    ))
    .bind(f.org)
    .bind(storage::TERM_PAGE)
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    let plan = plan.join("\n");
    assert_eq!(
        plan.matches("using message_search_terms_lookup").count(),
        4,
        "{plan}"
    );
    for bound in [
        "channel_id =",
        "term >",
        "channel_id >",
        ".message_id) < ROW",
    ] {
        assert!(
            plan.lines()
                .any(|line| line.contains("Index Cond:") && line.contains(bound)),
            "{plan}"
        );
    }
    assert!(!plan.contains("Seq Scan"), "{plan}");
    tx.rollback().await.unwrap();

    let m = f.post(f.channel, "xy").await;
    let mut tx = storage::lock(&f.pools.app, f.org, f.channel).await.unwrap();
    let message = storage::locked_message(&mut tx, f.org, f.channel, id(&m))
        .await
        .unwrap();
    let plan: Vec<String> =
        sqlx::query_scalar(&format!("EXPLAIN (COSTS OFF) {}", storage::OBSOLETE_TIDS))
            .bind(f.org)
            .bind(f.channel)
            .bind(message.id)
            .bind(&["xy"][..])
            .bind(&[message.created_at.as_str()][..])
            .fetch_all(&mut *tx)
            .await
            .unwrap();
    assert!(
        plan.iter()
            .any(|line| line.contains("using message_search_terms_lookup")),
        "{plan:?}"
    );
    sqlx::query(storage::ENABLE_TID_DELETE)
        .execute(&mut *tx)
        .await
        .unwrap();
    let plan: Vec<String> = sqlx::query_scalar(&format!("EXPLAIN (COSTS OFF) {}", storage::REMOVE))
        .bind(f.org)
        .bind(f.channel)
        .bind(message.id)
        .bind(&["(0,1)"][..])
        .fetch_all(&mut *tx)
        .await
        .unwrap();
    assert!(
        plan.iter().any(|line| line.contains("Tid Scan")),
        "{plan:?}"
    );
    sqlx::query("SET LOCAL enable_indexscan = on")
        .execute(&mut *tx)
        .await
        .unwrap();
    let plan: Vec<String> =
        sqlx::query_scalar(&format!("EXPLAIN (COSTS OFF) {}", storage::INSERT_MISSING))
            .bind(f.org)
            .bind(f.channel)
            .bind(message.id)
            .bind(&message.created_at)
            .bind(&["xy"][..])
            .fetch_all(&mut *tx)
            .await
            .unwrap();
    assert!(
        plan.iter()
            .any(|line| line.contains("using message_search_terms_lookup")),
        "{plan:?}"
    );
}

#[fukulow_test::test]
async fn repair_fails_closed_on_writer_parity_error(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let m = f.post(f.channel, "ababa").await;
    f.extra(&m, "zz").await;
    let before = f.rows().await;
    sqlx::raw_sql(
        "CREATE OR REPLACE FUNCTION public.fukulow_search_terms(body text)
        RETURNS SETOF text LANGUAGE sql AS 'SELECT NULL::text WHERE false'",
    )
    .execute(&f.pools.admin)
    .await
    .unwrap();
    assert_eq!(
        verify(&f.pools.app, f.org).await,
        Err(Failure::IncompatibleDatabase)
    );
    assert_eq!(
        repair(&f.pools.app, f.org).await,
        Err(Failure::IncompatibleDatabase)
    );
    assert_eq!(f.rows().await, before);
}

#[fukulow_test::test]
async fn search_term_keyset_covers_tied_keys_at_exact_page_boundaries(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let m = f.post(f.channel, "界").await;
    sqlx::query("INSERT INTO messages (organization_id,id,channel_id,sender,client_message_id,body,seq,created_at)
        SELECT organization_id,gen_random_uuid(),channel_id,sender,gen_random_uuid(),'ab',n+1,created_at
        FROM messages CROSS JOIN generate_series(1,513) n WHERE organization_id=$1 AND id=$2")
        .bind(f.org).bind(id(&m)).execute(&f.pools.admin).await.unwrap();
    for limit in [511i64, 512, 513] {
        sqlx::query(
            "INSERT INTO message_search_terms
            SELECT organization_id,channel_id,'ab',created_at,id
            FROM messages WHERE organization_id=$1 AND id<>$2 ORDER BY id LIMIT $3
            ON CONFLICT DO NOTHING",
        )
        .bind(f.org)
        .bind(id(&m))
        .bind(limit)
        .execute(&f.pools.admin)
        .await
        .unwrap();
        assert_eq!(
            verify(&f.pools.app, f.org).await.unwrap(),
            Report {
                messages_scanned: 514,
                messages_affected: 513 - limit as u64,
                missing: 513 - limit as u64,
                ..Default::default()
            }
        );
    }
}

#[fukulow_test::test]
async fn search_term_verify_fails_closed_on_out_of_bounds_body(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let m = f.post(f.channel, "界").await;
    sqlx::query("UPDATE messages SET body=repeat('abcd', 4001) WHERE organization_id=$1 AND id=$2")
        .bind(f.org)
        .bind(id(&m))
        .execute(&f.pools.admin)
        .await
        .unwrap();
    assert_eq!(
        verify(&f.pools.app, f.org).await,
        Err(Failure::InconsistentStorage)
    );
    assert_eq!(
        repair(&f.pools.app, f.org).await,
        Err(Failure::InconsistentStorage)
    );
}

#[fukulow_test::test]
async fn search_term_repair_handles_a_maximum_expansion_body(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let m = f.post(f.channel, &"ﷺ".repeat(4_000)).await;
    let original = f.rows().await;
    assert!(!original.is_empty());
    f.extra(&m, "zz").await;
    assert_eq!(
        fixed(&f.pools.app, f.org).await,
        Changes {
            messages: 1,
            removed: 1,
            inserted: 0
        }
    );
    assert_eq!(f.rows().await, original);
}
