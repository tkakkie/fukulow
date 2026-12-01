//! Search extraction candidate verified against the PostgreSQL oracle.

mod generated;
mod nfc;
mod scalar_parity;
mod startup;
mod tests;

fn mapping(scalar: char) -> Option<&'static str> {
    let map = generated::scalar::SCALAR_MAP;
    map.binary_search_by_key(&scalar, |&(code, _)| code)
        .ok()
        .map(|index| map[index].1)
}

// PostgreSQL text inputs are NUL-free.
fn normalize(value: &str) -> String {
    if value.is_ascii() {
        // lower(value COLLATE "C") changes only ASCII A–Z.
        return value.to_ascii_lowercase();
    }
    let mut mapped = String::with_capacity(value.len());
    for scalar in value.chars() {
        match mapping(scalar) {
            Some(replacement) => mapped.push_str(replacement),
            None => mapped.push(scalar),
        }
    }
    nfc::normalize(&mapped)
}

fn terms(normalized: &str) -> Vec<&str> {
    let boundaries: Vec<_> = normalized
        .char_indices()
        .map(|(offset, _)| offset)
        .chain(std::iter::once(normalized.len()))
        .collect();
    let mut terms = Vec::new();
    for window in boundaries.windows(3) {
        terms.push(&normalized[window[0]..window[2]]);
    }
    for window in boundaries.windows(4) {
        terms.push(&normalized[window[0]..window[3]]);
    }
    terms.sort_unstable();
    terms.dedup();
    terms
}
