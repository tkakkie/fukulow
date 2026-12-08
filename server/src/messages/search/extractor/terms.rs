//! Compact bytewise set of adjacent 2- and 3-scalar Search terms.

pub(in crate::messages) struct Terms {
    normalized: String,
    windows: Vec<u32>,
}

impl Terms {
    pub(in crate::messages) fn new(normalized: String, stopped: impl Fn() -> bool) -> Option<Self> {
        let scalars = normalized.chars().count();
        let mut windows = Vec::with_capacity(scalars.saturating_sub(1) + scalars.saturating_sub(2));
        let mut recent = [0; 3];
        let ends = normalized
            .char_indices()
            .map(|(offset, _)| offset)
            .chain(std::iter::once(normalized.len()));
        for (index, end) in ends.enumerate() {
            if index % 256 == 0 && stopped() {
                return None;
            }
            if index >= 2 {
                windows.push(pack(recent[1], end));
            }
            if index >= 3 {
                windows.push(pack(recent[0], end));
            }
            recent = [recent[1], recent[2], end];
        }
        // The largest sort has 143,997 entries, each comparing at most 12 bytes.
        if stopped() {
            return None;
        }
        windows.sort_unstable_by(|&a, &b| slice(&normalized, a).cmp(slice(&normalized, b)));
        if stopped() {
            return None;
        }
        windows.dedup_by(|a, b| slice(&normalized, *a) == slice(&normalized, *b));
        (!stopped()).then_some(Self {
            normalized,
            windows,
        })
    }

    pub(in crate::messages) fn find(&self, term: &str) -> Option<usize> {
        self.windows
            .binary_search_by(|&window| slice(&self.normalized, window).cmp(term))
            .ok()
    }

    pub(in crate::messages) fn iter(&self) -> impl ExactSizeIterator<Item = &str> {
        self.windows
            .iter()
            .map(|&window| slice(&self.normalized, window))
    }
}

// The low four bits hold the byte length (at most 12); the rest hold the
// start (below 288,000 bytes for a validated Message).
fn pack(start: usize, end: usize) -> u32 {
    ((start as u32) << 4) | (end - start) as u32
}

fn slice(normalized: &str, window: u32) -> &str {
    let start = (window >> 4) as usize;
    let len = (window & 0xf) as usize;
    &normalized[start..start + len]
}
