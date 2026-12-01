//! Parity tests for the production Search extractor.

use crate::messages::search::extractor::{Terms, mapping, nfc, normalize as normalize_bounded};

mod scalar_parity;
mod startup;

mod tests;

fn normalize(body: &str) -> String {
    normalize_bounded(body, || false).unwrap()
}

fn terms(normalized: &str) -> Vec<String> {
    Terms::new(normalized.into(), || false)
        .unwrap()
        .iter()
        .map(str::to_owned)
        .collect()
}
