use crate::messages::search::writer_database::{INCOMPATIBLE, check, compatible};

#[test]
fn search_database_metadata_rejects_incompatible_versions_and_encoding() {
    assert!(compatible("UTF8", "16.0", 180006));
    assert!(compatible("UTF8", "16.0", 189999));
    assert!(!compatible("UTF8", "16.0", 180005));
    assert!(!compatible("UTF8", "16.0", 190000));
    assert!(!compatible("LATIN1", "16.0", 180007));
    assert!(!compatible("UTF8", "17.0", 180007));
}

#[fukulow_test::test]
async fn search_database_check_detects_sql_parity_drift(pool: sqlx::PgPool) {
    let mut tx = pool.begin().await.unwrap();
    check(&mut tx).await.unwrap();

    // A one-scalar normalization change preserves the empty term set.
    sqlx::raw_sql(
        "SAVEPOINT valid_oracle;
         ALTER FUNCTION public.fukulow_search_normalize(text) RENAME TO original_search_normalize;
         CREATE FUNCTION public.fukulow_search_normalize(value text)
         RETURNS text LANGUAGE sql IMMUTABLE STRICT
         RETURN CASE WHEN value COLLATE pg_catalog.\"C\" = 'A' THEN value
                     ELSE public.original_search_normalize(value) END;",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    assert_eq!(check(&mut tx).await, Err(INCOMPATIBLE));

    sqlx::raw_sql(
        "ROLLBACK TO SAVEPOINT valid_oracle;
         CREATE OR REPLACE FUNCTION public.fukulow_search_terms(body text)
         RETURNS SETOF text LANGUAGE sql IMMUTABLE STRICT
         BEGIN ATOMIC SELECT body WHERE false; END;",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    assert_eq!(check(&mut tx).await, Err(INCOMPATIBLE));
    tx.rollback().await.unwrap();
}
