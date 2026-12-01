use sqlx::PgPool;

use super::mapping;

async fn compare_scalar_shard(pool: PgPool, start: u32, end: u32) {
    // For a single scalar the migration's outer NFC is redundant: the last
    // per-scalar NFKC already returns NFC. The generator queries M(c) directly.
    let actual: Vec<(i32, String)> = sqlx::query_as(
        "WITH mapped AS MATERIALIZED (
            SELECT code, public.fukulow_search_normalize(chr(code)) AS mapped
            FROM generate_series($1::int, $2::int) AS codes(code)
            WHERE code NOT BETWEEN 55296 AND 57343
         )
         SELECT code, mapped FROM mapped
         WHERE mapped COLLATE pg_catalog.\"C\" <> chr(code) COLLATE pg_catalog.\"C\"
         ORDER BY code",
    )
    .bind(start as i32)
    .bind(end as i32)
    .fetch_all(&pool)
    .await
    .unwrap();

    let mut actual = actual.iter().peekable();
    for code in start..=end {
        let Some(scalar) = char::from_u32(code) else {
            continue;
        };
        let expected = actual
            .next_if(|&&(mapped_code, _)| mapped_code == code as i32)
            .map(|(_, mapped)| mapped.as_str());
        assert_eq!(mapping(scalar), expected, "scalar map U+{code:04X}");
    }
    assert!(actual.next().is_none());
}

// First letters distribute the ranges across the four server-tests CI shards.
#[fukulow_test::test]
async fn ascii_through_u21fff_scalar_map(pool: PgPool) {
    compare_scalar_shard(pool, 1, 0x21fff).await;
}

#[fukulow_test::test]
async fn compare_u22000_to_u43fff_scalar_map(pool: PgPool) {
    compare_scalar_shard(pool, 0x22000, 0x43fff).await;
}

#[fukulow_test::test]
async fn match_u44000_to_u65fff_scalar_map(pool: PgPool) {
    compare_scalar_shard(pool, 0x44000, 0x65fff).await;
}

#[fukulow_test::test]
async fn verify_u66000_to_u87fff_scalar_map(pool: PgPool) {
    compare_scalar_shard(pool, 0x66000, 0x87fff).await;
}

#[fukulow_test::test]
async fn assert_u88000_to_ua9fff_scalar_map(pool: PgPool) {
    compare_scalar_shard(pool, 0x88000, 0xa9fff).await;
}

#[fukulow_test::test]
async fn compare_uaa000_to_ucbfff_scalar_map(pool: PgPool) {
    compare_scalar_shard(pool, 0xaa000, 0xcbfff).await;
}

#[fukulow_test::test]
async fn match_ucc000_to_uedfff_scalar_map(pool: PgPool) {
    compare_scalar_shard(pool, 0xcc000, 0xedfff).await;
}

#[fukulow_test::test]
async fn verify_uee000_to_u10ffff_scalar_map(pool: PgPool) {
    compare_scalar_shard(pool, 0xee000, 0x10ffff).await;
}
