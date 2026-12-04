use super::bounded_merge::{LIMIT, PAGE, compare_pages, query_page, ranked, reference_page};
use super::*;
use sqlx::PgConnection;

pub(super) const FIRST: (&str, Uuid) = ("infinity", Uuid::max());

pub(super) async fn selection(
    tx: &mut PgConnection,
    org: Uuid,
    scopes: &[Uuid],
    tokens: &[&str],
    candidates: &[&str],
    before: (&str, Uuid),
) -> Result<(String, Vec<String>), sqlx::Error> {
    let (ctes, _) = PAGE.split_once(",\ncandidates AS MATERIALIZED").unwrap();
    sqlx::query_as(&format!(
        "{ctes} SELECT driving.term, other_terms.terms FROM driving, other_terms"
    ))
    .bind(org)
    .bind(scopes)
    .bind(candidates)
    .bind(tokens)
    .bind(before.0)
    .bind(before.1)
    .fetch_one(tx)
    .await
}

#[test]
fn search_driving_ranks_distinct_scalar_grams_within_budget() {
    assert_eq!(
        ranked(&["abcdefghijklmnop", "uvw1xy", "開発", "犬", "開発"]),
        ["abc", "nop", "1xy", "開発", "w1x", "vw1", "uvw", "ijk"],
    );
    assert_eq!(
        ranked(&["開発", "🦉𐐀京x", "abce"]),
        ["abc", "𐐀京x", "bce", "開発", "🦉𐐀京"]
    );
    assert_eq!(ranked(&["犬", "界界界界", "界界"]), ["界界界", "界界"]);
    assert_eq!(ranked(&["犬", "界界界界"]), ["界界界"]);
}

#[fukulow_test::test]
async fn search_every_driving_candidate_matches_reference_with_rejected_rows(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let scope = [f.public, f.channel(false).await];
    for channel in scope {
        bulk(&f, channel, 1..=24, "開発 ticket42", "2 days", false).await;
        bulk(
            &f,
            channel,
            25..=60,
            "ticket4 ticket2 開発",
            "1 hour",
            false,
        )
        .await;
        bulk(
            &f,
            channel,
            61..=62,
            "t42 tic ick cke ket et4 開発",
            "2 hours",
            false,
        )
        .await;
    }
    crate::database::organization_read_only(&f.pools.app, f.org, async |tx| {
        sqlx::query("SET LOCAL plan_cache_mode = force_generic_plan")
            .execute(&mut *tx)
            .await?;
        for tokens in [["開発", "ticket42"], ["ticket42", "開発"]] {
            let candidates = ranked(&tokens);
            let mut cursor = (FIRST.0.to_owned(), FIRST.1);
            let mut total = 0;
            loop {
                let before = (cursor.0.as_str(), cursor.1);
                let expected = reference_page(tx, f.org, &scope, &tokens, "tic", before).await?;
                assert_eq!(
                    query_page(tx, f.org, &scope, &tokens, &candidates, before).await?,
                    expected
                );
                for candidate in &candidates {
                    assert_eq!(
                        query_page(tx, f.org, &scope, &tokens, &[*candidate], before).await?,
                        expected,
                        "forced {candidate} with {before:?}"
                    );
                }
                total += expected.len().min(LIMIT);
                if expected.len() <= LIMIT {
                    break;
                }
                let (id, at) = &expected[LIMIT - 1];
                cursor = (at.clone(), *id);
            }
            assert_eq!(total, 48);
        }
        Ok::<_, sqlx::Error>(())
    })
    .await
    .unwrap();
}

#[fukulow_test::test]
async fn search_driving_changes_at_tied_cursor_keys_without_losing_messages(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let scope = [f.public];
    let tokens = ["開発", "ticket42"];
    let candidates = ranked(&tokens);
    bulk(&f, f.public, 1..=105, "開発 ticket42", "1 day", false).await;
    bulk(&f, f.public, 106..=165, "ticket4", "1 minute", false).await;
    bulk(
        &f,
        f.public,
        166..=180,
        "t42 開発 cke ket et4 ick",
        "2 days",
        false,
    )
    .await;

    crate::database::organization_read_only(&f.pools.app, f.org, async |tx| {
        let first = query_page(tx, f.org, &scope, &tokens, &candidates, FIRST).await?;
        assert_eq!(first.len(), LIMIT + 1);
        let (id, at) = &first[LIMIT - 1];
        assert_eq!(at, &first[LIMIT].1);
        assert_eq!(
            selection(tx, f.org, &scope, &tokens, &candidates, FIRST)
                .await?
                .0,
            "t42"
        );
        assert_eq!(
            selection(tx, f.org, &scope, &tokens, &candidates, (at, *id))
                .await?
                .0,
            "tic"
        );
        Ok::<_, sqlx::Error>(())
    })
    .await
    .unwrap();
    compare_pages(&f, &scope, "開発 ticket42", 105).await;
}

#[fukulow_test::test]
async fn search_saturated_driving_counts_tie_at_the_scope_wide_cap(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let scope = [f.public, f.channel(false).await];
    for channel in scope {
        bulk(&f, channel, 1..=8192, "needle", "1 day", false).await;
    }
    bulk(&f, f.public, 8193..=8193, "nee", "1 hour", false).await;
    crate::database::organization_read_only(&f.pools.app, f.org, async |tx| {
        let tokens = ["needle"];
        let candidates = ranked(&tokens);
        let (chosen, _) = selection(tx, f.org, &scope, &tokens, &candidates, FIRST).await?;
        assert_eq!(chosen, "nee");
        let expected = reference_page(tx, f.org, &scope, &tokens, "nee", FIRST).await?;
        assert_eq!(
            query_page(tx, f.org, &scope, &tokens, &candidates, FIRST).await?,
            expected
        );
        Ok::<_, sqlx::Error>(())
    })
    .await
    .unwrap();
}

#[fukulow_test::test]
async fn search_driving_budget_excludes_a_rarer_ninth_gram(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let scope = [f.public];
    let tokens = ["abcdefghijklmnop", "uvw1xy", "開発"];
    let candidates = ranked(&tokens);
    assert_eq!(candidates.len(), 8);
    assert!(!candidates.contains(&"efg"));
    bulk(
        &f,
        f.public,
        1..=1,
        "abc nop 1xy 開発 w1x vw1 uvw ijk",
        "1 day",
        false,
    )
    .await;
    crate::database::organization_read_only(&f.pools.app, f.org, async |tx| {
        assert_eq!(
            selection(tx, f.org, &scope, &tokens, &candidates, FIRST)
                .await?
                .0,
            "abc"
        );
        let mut over_budget = candidates.clone();
        over_budget.push("efg");
        assert_eq!(
            selection(tx, f.org, &scope, &tokens, &over_budget, FIRST)
                .await?
                .0,
            "abc"
        );
        assert_eq!(
            selection(tx, f.org, &scope, &tokens, &["abc", "efg"], FIRST)
                .await?
                .0,
            "efg"
        );
        assert!(
            query_page(tx, f.org, &scope, &tokens, &candidates, FIRST)
                .await?
                .is_empty()
        );
        Ok::<_, sqlx::Error>(())
    })
    .await
    .unwrap();
}

#[fukulow_test::test]
async fn search_probes_other_tokens_first_and_still_probes_the_old_default(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let good = id(&f.post(f.public, "開発 ticket42").await);
    let missing = id(&f.post(f.public, "開発 ticket42").await);
    // Simulate a stale term set to distinguish the old-default probe from the body recheck.
    sqlx::query("DELETE FROM message_search_terms WHERE organization_id=$1 AND message_id=$2 AND term='tic'")
        .bind(f.org)
        .bind(missing)
        .execute(&f.pools.admin)
        .await
        .unwrap();
    bulk(&f, f.public, 3..=5, "開発 ticket4", "1 day", false).await;

    crate::database::organization_read_only(&f.pools.app, f.org, async |tx| {
        let scope = [f.public];
        for tokens in [["開発", "ticket42"], ["ticket42", "開発"]] {
            let candidates = ranked(&tokens);
            let (chosen, probes) =
                selection(tx, f.org, &scope, &tokens, &candidates, FIRST).await?;
            assert_eq!(chosen, "t42");
            assert_eq!(probes, ["開発", "cke", "et4", "ick", "ket", "tic"]);
            let expected = reference_page(tx, f.org, &scope, &tokens, "tic", FIRST).await?;
            assert_eq!(expected.iter().map(|row| row.0).collect::<Vec<_>>(), [good]);
            assert_eq!(
                query_page(tx, f.org, &scope, &tokens, &candidates, FIRST).await?,
                expected
            );
        }
        Ok::<_, sqlx::Error>(())
    })
    .await
    .unwrap();
}

#[fukulow_test::test]
async fn search_driving_counts_tombstones_without_returning_them(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let hit = id(&f.post(f.public, "開発 ticket42").await);
    let deleted = id(&f.post(f.public, "t42").await);
    let deleted_match = id(&f.post(f.public, "開発 ticket42").await);
    sqlx::query("UPDATE messages SET deleted=true WHERE organization_id=$1 AND id=ANY($2)")
        .bind(f.org)
        .bind(&[deleted, deleted_match][..])
        .execute(&f.pools.admin)
        .await
        .unwrap();
    bulk(&f, f.public, 4..=5, "ticket4", "1 day", false).await;
    let tokens = ["開発", "ticket42"];
    let candidates = ranked(&tokens);
    crate::database::organization_read_only(&f.pools.app, f.org, async |tx| {
        assert_eq!(
            selection(tx, f.org, &[f.public], &tokens, &candidates, FIRST)
                .await?
                .0,
            "開発"
        );
        let rows = query_page(tx, f.org, &[f.public], &tokens, &["t42"], FIRST).await?;
        assert_eq!(rows.iter().map(|row| row.0).collect::<Vec<_>>(), [hit]);
        Ok::<_, sqlx::Error>(())
    })
    .await
    .unwrap();
    assert_eq!(
        ids(&page(&f, &f.token, "開発 ticket42", None, None).await),
        [hit]
    );
}
