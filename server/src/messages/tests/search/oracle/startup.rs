//! Database compatibility check for a future Search extractor activation.

use sqlx::PgConnection;

const SAMPLE: &[&str] = &[
    " ASCII AbZ ",
    "A",
    "a\u{345}\u{300}b",
    "Ｆｏｏ Straße ﬁ\u{34f}ß",
    "\u{1100}\u{1161}\u{11a8}\u{ac00}\u{11a7}",
];

fn compatible(encoding: &str, unicode: &str, version: i32) -> bool {
    encoding == "UTF8" && unicode == "16.0" && (180006..190000).contains(&version)
}

pub(super) async fn check(connection: &mut PgConnection) -> Result<(), sqlx::Error> {
    let (encoding, unicode, version): (String, String, i32) = sqlx::query_as(
        "SELECT current_setting('server_encoding'), pg_catalog.unicode_version(),
                current_setting('server_version_num')::int",
    )
    .fetch_one(&mut *connection)
    .await?;
    if !compatible(&encoding, &unicode, version) {
        return Err(sqlx::Error::Protocol("incompatible Search database".into()));
    }
    let rows: Vec<(String, Vec<String>)> = sqlx::query_as(
        "SELECT public.fukulow_search_normalize(body),
                ARRAY(SELECT term FROM public.fukulow_search_terms(body) AS term ORDER BY term COLLATE pg_catalog.\"C\")
         FROM unnest($1::text[]) WITH ORDINALITY AS sample(body, ordinal)
         ORDER BY ordinal",
    )
    .bind(SAMPLE)
    .fetch_all(connection)
    .await?;

    if rows.len() != SAMPLE.len()
        || SAMPLE
            .iter()
            .zip(rows)
            .any(|(input, (sql_normalized, sql_terms))| {
                let normalized = super::normalize(input);
                normalized != sql_normalized || super::terms(&normalized) != sql_terms
            })
    {
        return Err(sqlx::Error::Protocol("incompatible Search database".into()));
    }
    Ok(())
}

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
    assert_incompatible(check(&mut tx).await);

    sqlx::raw_sql(
        "ROLLBACK TO SAVEPOINT valid_oracle;
         CREATE OR REPLACE FUNCTION public.fukulow_search_terms(body text)
         RETURNS SETOF text LANGUAGE sql IMMUTABLE STRICT
         BEGIN ATOMIC SELECT body WHERE false; END;",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    assert_incompatible(check(&mut tx).await);
    tx.rollback().await.unwrap();
}

fn assert_incompatible(result: Result<(), sqlx::Error>) {
    assert!(matches!(
        result,
        Err(sqlx::Error::Protocol(ref message)) if message == "incompatible Search database"
    ));
}
