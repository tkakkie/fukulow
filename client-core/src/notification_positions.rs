use std::collections::BTreeSet;

use crate::{MAIN_MESSAGE_LIMIT, Range, merge::coalesce};

const DECIDED_LIMIT: usize = 200;

/// An independent notification floor. Only complete event envelopes supply coverage.
pub struct NotificationPositions {
    floor: i64,
    gaps: Vec<Range>,
    decided: BTreeSet<i64>,
}

impl NotificationPositions {
    pub fn new(floor: i64) -> Self {
        Self {
            floor,
            gaps: Vec::new(),
            decided: BTreeSet::new(),
        }
    }

    pub fn floor(&self) -> i64 {
        self.floor
    }

    /// Return whether this Create is new to the decision ledger.
    pub fn observe(&mut self, seq: i64, create: bool) -> bool {
        if seq <= self.floor {
            return false;
        }
        let decide = create && self.decided.insert(seq);
        self.gaps.push(Range {
            start: seq,
            end: seq,
        });
        self.gaps = coalesce(std::mem::take(&mut self.gaps));
        self.advance(self.floor);
        if self.decided.len() > DECIDED_LIMIT
            && let Some(&highest) = self.decided.last()
        {
            self.advance(highest);
        }
        // Retired noncontiguous coverage can be recovered by the next bounded event read.
        self.gaps.truncate(MAIN_MESSAGE_LIMIT);
        decide
    }

    /// Skip the unprocessed tail of a capped event read.
    pub fn advance(&mut self, through: i64) {
        self.floor = self.floor.max(through);
        let covered = self
            .gaps
            .partition_point(|range| range.start <= self.floor.saturating_add(1));
        if let Some(range) = self.gaps.drain(..covered).next_back() {
            self.floor = self.floor.max(range.end);
        }
        self.decided.retain(|seq| *seq > self.floor);
    }
}
