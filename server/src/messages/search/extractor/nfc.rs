//! Unicode 16.0 canonical normalization (UAX #15).

use super::generated::nfc::{CCC, COMPOSITION, DECOMPOSITION};

const S_BASE: u32 = 0xac00;
const L_BASE: u32 = 0x1100;
const V_BASE: u32 = 0x1161;
const T_BASE: u32 = 0x11a7;
const L_COUNT: u32 = 19;
const V_COUNT: u32 = 21;
const T_COUNT: u32 = 28;
const N_COUNT: u32 = V_COUNT * T_COUNT;
const S_COUNT: u32 = L_COUNT * N_COUNT;

fn combining_class(scalar: char) -> u8 {
    CCC.binary_search_by_key(&scalar, |&(code, _)| code)
        .map_or(0, |index| CCC[index].1)
}

fn decompose(scalar: char, result: &mut Vec<char>) {
    let code = u32::from(scalar);
    if (S_BASE..S_BASE + S_COUNT).contains(&code) {
        let index = code - S_BASE;
        result.extend(char::from_u32(L_BASE + index / N_COUNT));
        result.extend(char::from_u32(V_BASE + index % N_COUNT / T_COUNT));
        let trailing = index % T_COUNT;
        if trailing != 0 {
            result.extend(char::from_u32(T_BASE + trailing));
        }
    } else if let Ok(index) = DECOMPOSITION.binary_search_by_key(&scalar, |&(code, _)| code) {
        for part in DECOMPOSITION[index].1.chars() {
            decompose(part, result);
        }
    } else {
        result.push(scalar);
    }
}

fn compose(first: char, second: char) -> Option<char> {
    let a = u32::from(first);
    let b = u32::from(second);
    if (L_BASE..L_BASE + L_COUNT).contains(&a) && (V_BASE..V_BASE + V_COUNT).contains(&b) {
        return char::from_u32(S_BASE + (a - L_BASE) * N_COUNT + (b - V_BASE) * T_COUNT);
    }
    if (S_BASE..S_BASE + S_COUNT).contains(&a)
        && (a - S_BASE).is_multiple_of(T_COUNT)
        && (T_BASE + 1..T_BASE + T_COUNT).contains(&b)
    {
        return char::from_u32(a + b - T_BASE);
    }
    COMPOSITION
        .binary_search_by_key(&(first, second), |&(pair, _)| pair)
        .ok()
        .map(|index| COMPOSITION[index].1)
}

#[cfg(test)]
pub(in crate::messages) fn normalize(value: &str) -> String {
    normalize_bounded(value, value.chars().count() * 4, &|| false).unwrap()
}

#[cfg(test)]
pub(in crate::messages) fn mapped_decomposition_bound() -> usize {
    let mut scratch = Vec::new();
    ('\0'..=char::MAX)
        .map(|scalar| {
            scratch.clear();
            if let Some(mapped) = super::mapping(scalar) {
                for part in mapped.chars() {
                    decompose(part, &mut scratch);
                }
            } else {
                decompose(scalar, &mut scratch);
            }
            scratch.len()
        })
        .max()
        .unwrap()
}

pub(super) fn normalize_bounded(
    value: &str,
    bound: usize,
    stopped: &impl Fn() -> bool,
) -> Option<String> {
    let mut decomposed = Vec::with_capacity(bound);
    for (index, scalar) in value.chars().enumerate() {
        if index % 256 == 0 && stopped() {
            return None;
        }
        decompose(scalar, &mut decomposed);
    }

    // Stable ordering preserves the order of marks in the same combining class.
    // Even a single sort of a whole combining run is bounded by the input expansion.
    for marks in decomposed.split_mut(|&scalar| combining_class(scalar) == 0) {
        if stopped() {
            return None;
        }
        marks.sort_by_key(|&mark| combining_class(mark));
    }

    let mut composed = Vec::with_capacity(decomposed.len());
    let mut starter = None;
    let mut last_class = 0;
    for (index, scalar) in decomposed.into_iter().enumerate() {
        if index % 256 == 0 && stopped() {
            return None;
        }
        let class = combining_class(scalar);
        if (last_class == 0 || last_class < class)
            && let Some(index) = starter
            && let Some(composite) = compose(composed[index], scalar)
        {
            composed[index] = composite;
            continue;
        }
        if class == 0 {
            starter = Some(composed.len());
        }
        last_class = class;
        composed.push(scalar);
    }
    let mut normalized = String::with_capacity(4 * composed.len());
    normalized.extend(composed);
    (!stopped()).then_some(normalized)
}
