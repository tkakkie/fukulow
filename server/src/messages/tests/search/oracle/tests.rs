use std::{collections::BTreeSet, path::Path, process::Command};

use rand::{RngExt, SeedableRng, rngs::StdRng};
use sha2::{Digest, Sha256};
use sqlx::PgPool;

use super::{nfc, normalize, terms};

#[test]
fn search_preparation_bound_covers_every_mapped_scalar() {
    use crate::messages::search::extractor::MAX_DECOMPOSED_PER_SCALAR;

    assert_eq!(nfc::mapped_decomposition_bound(), MAX_DECOMPOSED_PER_SCALAR);
    let expanded = normalize(&"\u{fdfa}".repeat(4000));
    assert_eq!(expanded.chars().count(), 72_000);
    assert!(terms(&expanded).len() <= 143_997);
}

struct NormalizationCase {
    part: usize,
    line: usize,
    columns: [String; 5],
}

fn normalization_cases() -> Vec<NormalizationCase> {
    let corpus = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("src/messages/search/extractor/ucd16/NormalizationTest.txt.gz");
    let output = Command::new("gzip")
        .arg("-dc")
        .arg(corpus)
        .output()
        .unwrap();
    assert!(output.status.success());
    let text = String::from_utf8(output.stdout).unwrap();
    let mut part = 0;
    text.lines()
        .enumerate()
        .filter_map(|(line, text)| {
            let data = text.split('#').next().unwrap().trim();
            if let Some(section) = data.strip_prefix("@Part") {
                part = section.parse().unwrap();
                return None;
            }
            if data.is_empty() {
                return None;
            }
            let columns = data
                .strip_suffix(';')
                .unwrap()
                .split(';')
                .map(|column| {
                    column
                        .split_ascii_whitespace()
                        .map(|code| char::from_u32(u32::from_str_radix(code, 16).unwrap()).unwrap())
                        .collect::<String>()
                })
                .collect::<Vec<_>>()
                .try_into()
                .unwrap();
            Some(NormalizationCase {
                part,
                line: line + 1,
                columns,
            })
        })
        .collect()
}

#[test]
fn search_nfc_passes_unicode_16_conformance() {
    let cases = normalization_cases();
    let mut listed = BTreeSet::new();
    let mut parts = BTreeSet::new();
    for NormalizationCase {
        part,
        line,
        columns: [c1, c2, c3, c4, c5],
    } in cases
    {
        parts.insert(part);
        for (input, expected) in [(&c1, &c2), (&c2, &c2), (&c3, &c2), (&c4, &c4), (&c5, &c4)] {
            assert_eq!(&nfc::normalize(input), expected, "Part {part}, line {line}");
        }
        if part == 1 {
            let mut scalars = c1.chars();
            listed.insert(scalars.next().unwrap());
            assert_eq!(scalars.next(), None);
        }
    }
    assert_eq!(parts, BTreeSet::from_iter(0..=5));
    for scalar in ('\0'..=char::MAX).filter(|scalar| !listed.contains(scalar)) {
        let mut bytes = [0; 4];
        let input: &str = scalar.encode_utf8(&mut bytes);
        assert_eq!(nfc::normalize(input), input, "U+{:04X}", u32::from(scalar));
    }
}

fn seeded_bodies() -> Vec<String> {
    const PIECES: &[&str] = &[
        " AbZ ",
        "a\u{345}\u{300}b",
        "\u{301}\u{323}\u{300}\u{34f}\u{315}\u{316}",
        "\u{1100}\u{1161}\u{11a8}\u{ac00}\u{11a7}",
        "Ａßﬃﷺ",
        "\u{ad}\u{200d}\u{fe0f}\u{e0100}",
        "\u{378}\u{fdd0}\u{10ffff}",
        "\u{e000}\u{f0000}",
    ];
    let mut rng = StdRng::seed_from_u64(515);
    (0..512)
        .map(|index| {
            let mut body = String::from(PIECES[index % PIECES.len()]);
            for _ in 0..rng.random_range(1..32) {
                if rng.random_bool(0.25) {
                    let code = rng.random_range(1..=0x10ffff);
                    body.extend(char::from_u32(code));
                } else {
                    body.push_str(PIECES[rng.random_range(0..PIECES.len())]);
                }
            }
            body
        })
        .collect()
}

fn p1_body(alphabet: u32) -> String {
    (0..4000)
        .map(|n| {
            let digest = Sha256::digest(format!("160/{n}"));
            let sample = u32::from(u16::from_be_bytes([digest[0], digest[1]]));
            char::from_u32(0x20000 + sample % alphabet).unwrap()
        })
        .collect()
}

async fn compare_bodies(pool: &PgPool, inputs: &[&str]) {
    let rows: Vec<(i64, String, String, Vec<String>)> = sqlx::query_as(
        "SELECT ordinal, normalize(body, NFC), public.fukulow_search_normalize(body),
                ARRAY(SELECT term FROM public.fukulow_search_terms(body) AS term ORDER BY term COLLATE pg_catalog.\"C\")
         FROM unnest($1::text[]) WITH ORDINALITY AS inputs(body, ordinal)",
    )
    .bind(inputs)
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(rows.len(), inputs.len());
    for (index, sql_nfc, sql_normalized, sql_terms) in rows {
        let body = inputs[index as usize - 1];
        let normalized = normalize(body);
        let context = || body.chars().take(32).collect::<String>();
        assert!(nfc::normalize(body) == sql_nfc, "NFC for {:?}", context());
        assert!(
            normalized == sql_normalized,
            "Search normalization for {:?}",
            context()
        );
        assert!(
            terms(&normalized) == sql_terms,
            "Search terms for {:?}",
            context()
        );
    }
}

#[fukulow_test::test]
async fn corpus_parity(pool: PgPool) {
    let mut inputs: BTreeSet<_> = normalization_cases()
        .into_iter()
        .flat_map(|case| case.columns)
        // PostgreSQL text cannot represent NUL.
        .filter(|input| !input.contains('\0'))
        .collect();
    inputs.extend(seeded_bodies());
    let inputs: Vec<_> = inputs.iter().map(String::as_str).collect();
    for batch in inputs.chunks(512) {
        compare_bodies(&pool, batch).await;
    }
}

#[fukulow_test::test]
async fn search_nfc_and_terms_match_postgres_on_body_limits_and_p1(pool: PgPool) {
    let original = p1_body(65536);
    let control = p1_body(4);
    assert_eq!(terms(&normalize(&original)).len(), 7997);
    assert_eq!(terms(&normalize(&control)).len(), 80);
    compare_bodies(
        &pool,
        &[
            "",
            "A",
            "Load test message",
            "\u{ad}\u{34f}\u{200d}\u{e0100}",
            &original,
            &control,
            &"A".repeat(4000),
            &format!("a{}", "\u{315}\u{300}\u{316}".repeat(1333)),
            &"\u{fdfa}".repeat(4000),
        ],
    )
    .await;
}
