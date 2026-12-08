//! Fail closed at startup if the database disagrees with the Search writer.

use sqlx::{PgConnection, PgPool};

use super::extractor::{Terms, normalize};

pub(in crate::messages) const INCOMPATIBLE: &str = "incompatible Search database";

const SAMPLE: &[&str] = &[
    " ASCII AbZ ",
    "A",
    "a\u{345}\u{300}b",
    "Ｆｏｏ Straße ﬁ\u{34f}ß",
    "\u{1100}\u{1161}\u{11a8}\u{ac00}\u{11a7}",
];

pub(in crate::messages) fn compatible(encoding: &str, unicode: &str, version: i32) -> bool {
    encoding == "UTF8" && unicode == "16.0" && (180006..190000).contains(&version)
}

pub async fn validate_writer_metadata(pool: &PgPool) -> Result<(), &'static str> {
    let mut connection = crate::database::acquire(pool)
        .await
        .map_err(|_| INCOMPATIBLE)?;
    check_metadata(&mut connection).await
}

pub(in crate::messages) async fn check_metadata(
    connection: &mut PgConnection,
) -> Result<(), &'static str> {
    let (encoding, unicode, version): (String, String, i32) = sqlx::query_as(
        "SELECT pg_catalog.current_setting('server_encoding'), pg_catalog.unicode_version(),
                pg_catalog.current_setting('server_version_num')::int",
    )
    .fetch_one(connection)
    .await
    .map_err(|_| INCOMPATIBLE)?;
    if !compatible(&encoding, &unicode, version) {
        return Err(INCOMPATIBLE);
    }
    Ok(())
}

pub async fn validate_writer_parity(pool: &PgPool) -> Result<(), &'static str> {
    let mut connection = crate::database::acquire(pool)
        .await
        .map_err(|_| INCOMPATIBLE)?;
    check(&mut connection).await
}

pub(in crate::messages) async fn check(connection: &mut PgConnection) -> Result<(), &'static str> {
    let rows: Vec<(String, Vec<String>)> = sqlx::query_as(
        "SELECT public.fukulow_search_normalize(body),
                ARRAY(SELECT term FROM public.fukulow_search_terms(body) AS term ORDER BY term COLLATE pg_catalog.\"C\")
         FROM unnest($1::text[]) WITH ORDINALITY AS sample(body, ordinal)
         ORDER BY ordinal",
    )
    .bind(SAMPLE)
    .fetch_all(connection)
    .await
    .map_err(|_| INCOMPATIBLE)?;

    if rows.len() != SAMPLE.len() {
        return Err(INCOMPATIBLE);
    }
    for (input, (sql_normalized, sql_terms)) in SAMPLE.iter().zip(rows) {
        let normalized = normalize(input, || false).ok_or(INCOMPATIBLE)?;
        if normalized.as_bytes() != sql_normalized.as_bytes() {
            return Err(INCOMPATIBLE);
        }
        let terms = Terms::new(normalized, || false).ok_or(INCOMPATIBLE)?;
        if terms.iter().ne(sql_terms.iter().map(String::as_str)) {
            return Err(INCOMPATIBLE);
        }
    }
    Ok(())
}
