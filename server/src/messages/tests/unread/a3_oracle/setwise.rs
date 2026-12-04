use super::*;
use crate::messages::unread::LIST_COUNTS_SQL;

const BEFORE: &str = include_str!("../counts_pre_setwise.sql");
const MODES: [&str; 2] = ["force_custom_plan", "force_generic_plan"];

#[derive(Debug, PartialEq, Eq, PartialOrd, Ord, sqlx::FromRow)]
struct CountRow {
    channel_id: Uuid,
    as_of_seq: i64,
    read_seq: i64,
    missing_position: bool,
    main_unread_count: i64,
    unread_count: i64,
    main_mention_unread_count: i64,
    mention_unread_count: i64,
    count_drift: bool,
}

async fn compare(
    reader: &PgPool,
    org: Uuid,
    member: Uuid,
    revision: i64,
    ids: &[Uuid],
    mode: &str,
    context: &str,
) -> Vec<CountRow> {
    crate::database::organization_read_only(reader, org, async |tx| {
        sqlx::query(&format!("SET LOCAL plan_cache_mode={mode}"))
            .execute(&mut *tx)
            .await?;
        let mut arms = Vec::new();
        for sql in [BEFORE, LIST_COUNTS_SQL] {
            let mut rows = sqlx::query_as::<_, CountRow>(sql)
                .bind(org)
                .bind(member)
                .bind(revision)
                .bind(ids)
                .fetch_all(&mut *tx)
                .await?;
            rows.sort_unstable();
            arms.push(rows);
        }
        assert_eq!(arms[0], arms[1], "{context} member={member} {mode}");
        Ok::<_, sqlx::Error>(arms.pop().unwrap())
    })
    .await
    .unwrap()
}

async fn compare_seed(pool: &PgPool, seed: u64) {
    let world = World::new(pool).await;
    let mut rng = Rng(seed);
    let mut keys = Vec::new();
    for n in 0..STEPS {
        let action = step(&world, pool, &mut rng, &mut keys).await;
        let context = format!("seed={seed:x} step={n}: {action}");
        for (member, _) in &world.members {
            let revision = world.revision(pool, *member).await;
            for mode in MODES {
                compare(
                    &world.reader,
                    world.org,
                    *member,
                    revision,
                    &world.channels,
                    mode,
                    &context,
                )
                .await;
            }
        }
    }
    world.reader.close().await;
}

#[fukulow_test::test]
async fn setwise_counts_equal_previous_sql_after_every_random_step(pool: PgPool) {
    compare_seed(&pool, SEEDS[0]).await;
}

#[fukulow_test::test]
async fn setwise_counts_equal_previous_sql_after_every_random_step_seed_1(pool: PgPool) {
    compare_seed(&pool, SEEDS[1]).await;
}

#[fukulow_test::test]
async fn setwise_counts_equal_previous_sql_after_every_random_step_seed_2(pool: PgPool) {
    compare_seed(&pool, SEEDS[2]).await;
}

#[fukulow_test::test]
async fn setwise_counts_match_previous_sql_for_missing_rows_and_drift(pool: PgPool) {
    let (app, org, sender, drift, author) = fixture(&pool).await;
    let reader = Uuid::new_v4();
    let token = member(&pool, org, reader).await;
    let [no_appends, no_sequence, no_position, no_topics] = std::array::from_fn(|_| Uuid::new_v4());
    for id in [no_appends, no_sequence, no_position, no_topics] {
        channel(&pool, org, id, sender, false).await;
    }
    let first = post(&app, &author, drift, Some("Drift")).await;
    let topic = first["topic_id"].as_str().unwrap();
    mark(&app, &token, drift, Some(topic), 1).await;
    post(&app, &author, drift, Some("Drift")).await;
    post(&app, &author, drift, Some("Live")).await;
    post(&app, &author, no_appends, Some("No appends")).await;
    post(&app, &author, no_sequence, Some("No sequence")).await;
    post(&app, &author, no_position, Some("No position")).await;
    post(&app, &author, no_topics, None).await;

    sqlx::query(
        "DELETE FROM message_append_counts WHERE organization_id=$1 AND
        ((channel_id=$2 AND scope_id=$3) OR channel_id=$4)",
    )
    .bind(org)
    .bind(drift)
    .bind(Uuid::parse_str(topic).unwrap())
    .bind(no_appends)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("DELETE FROM channel_message_sequences WHERE organization_id=$1 AND channel_id=$2")
        .bind(org)
        .bind(no_sequence)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM channel_read_positions WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3")
        .bind(org).bind(no_position).bind(reader).execute(&pool).await.unwrap();
    let ids = [
        drift,
        no_appends,
        no_sequence,
        no_position,
        no_topics,
        drift,
    ];
    let app_pool = crate::test_app_pool(pool.clone()).await;
    for mode in MODES {
        let rows = compare(&app_pool, org, reader, 0, &ids, mode, "edge cases").await;
        assert_eq!(rows.len(), ids.len());
        assert_eq!(rows.iter().filter(|row| row.channel_id == drift).count(), 2);
        for row in rows {
            let (watermark, read, missing, main, unread, drifted) = match row.channel_id {
                id if id == drift => (3, 0, false, 0, 1, true),
                id if id == no_appends => (1, 0, false, 0, 0, false),
                id if id == no_sequence => (0, 0, false, 0, 0, false),
                id if id == no_position => (1, 1, true, 0, 0, false),
                id if id == no_topics => (1, 0, false, 1, 1, false),
                id => panic!("unexpected Channel {id}"),
            };
            assert_eq!(
                row,
                CountRow {
                    channel_id: row.channel_id,
                    as_of_seq: watermark,
                    read_seq: read,
                    missing_position: missing,
                    main_unread_count: main,
                    unread_count: unread,
                    main_mention_unread_count: 0,
                    mention_unread_count: 0,
                    count_drift: drifted,
                }
            );
        }
    }
    app_pool.close().await;
}
