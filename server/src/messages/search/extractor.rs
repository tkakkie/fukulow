//! PostgreSQL-compatible normalization of Search writer input.

mod generated;
pub(in crate::messages) mod nfc;
mod terms;

pub(in crate::messages) use terms::Terms;

// Exhaustively checked against the scalar map and Unicode 16.0 canonical decompositions.
pub(in crate::messages) const MAX_DECOMPOSED_PER_SCALAR: usize = 18;

pub(in crate::messages) fn mapping(scalar: char) -> Option<&'static str> {
    let map = generated::scalar::SCALAR_MAP;
    map.binary_search_by_key(&scalar, |&(code, _)| code)
        .ok()
        .map(|index| map[index].1)
}

// PostgreSQL text inputs are NUL-free.
pub(in crate::messages) fn normalize(value: &str, stopped: impl Fn() -> bool) -> Option<String> {
    if value.is_ascii() {
        // lower(value COLLATE "C") changes only ASCII A–Z.
        return (!stopped()).then(|| value.to_ascii_lowercase());
    }
    let bound = value.chars().count() * MAX_DECOMPOSED_PER_SCALAR;
    let mut mapped = String::with_capacity(4 * bound);
    for (index, scalar) in value.chars().enumerate() {
        if index % 256 == 0 && stopped() {
            return None;
        }
        match mapping(scalar) {
            Some(replacement) => mapped.push_str(replacement),
            None => mapped.push(scalar),
        }
    }
    nfc::normalize_bounded(&mapped, bound, &stopped)
}
