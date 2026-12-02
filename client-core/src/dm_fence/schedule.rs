//! Bounded discovery work for one DM list.

use super::{BaselineChange, Effect, Slot, Token};

pub const DELTA: usize = 0;
pub const COVERAGE: usize = 1;
pub const HELD: usize = 2;
pub const BROWSE: usize = 3;
pub const RECOVERY: usize = 4;
// Each flag occupies five bits, one per lane.
const PENDING: u32 = 1;
const DONE: u32 = 1 << 5;
const STOPPED: u32 = 1 << 10;
const ERROR: u32 = 1 << 15;
const EVERY_LANE: u32 = 0b11111;
const ALL_FLAGS: u32 = PENDING | DONE | STOPPED | ERROR;

#[derive(Clone, Copy, Default)]
pub struct Lane {
    pub cursor: Token,
    pub retry_at: Token,
    pub attempt: u8,
}

pub struct Schedule {
    pub lanes: [Lane; 5],
    flags: u32,
    pub lane: usize,
    pub batch: Vec<Slot>,
    round: Vec<Slot>,
    round_start: usize,
    pub needs_round: bool,
    pub budget: u8,
    used: u8,
    shared: u8,
    rotation: usize,
    pub notice: u8,
    pub peer: Slot,
    pub renewed: bool,
    pub recovered: Slot,
    pub absent: bool,
    pub queued: bool,
    pub status: u8,
}

impl Default for Schedule {
    fn default() -> Self {
        Self {
            lanes: [Lane::default(); 5],
            flags: PENDING | PENDING << COVERAGE,
            lane: DELTA,
            batch: Vec::new(),
            round: Vec::new(),
            round_start: 0,
            needs_round: true,
            budget: 5,
            used: 0,
            shared: 0,
            rotation: 0,
            notice: 0,
            peer: 0,
            renewed: false,
            recovered: 0,
            absent: false,
            queued: false,
            status: 0,
        }
    }
}

impl Schedule {
    #[inline(never)]
    pub fn demand(&mut self, periodic: bool, notice: bool, busy: bool) {
        if periodic {
            self.budget = 5;
            self.used = 0;
            self.shared = 0;
            self.rotation = (self.rotation + 1) % 3;
            self.notice = 0;
        }
        if notice && self.notice == 0 && self.used & 1 != 0 {
            self.notice = 1;
        }
        self.flags = (self.flags & !(EVERY_LANE * STOPPED)) | PENDING | PENDING << COVERAGE;
        self.needs_round = true;
        self.queued |= busy;
    }

    pub fn browse(&mut self) {
        self.flags &= !(STOPPED << BROWSE);
        if self.flags & (DONE << BROWSE) == 0 {
            self.flags |= PENDING << BROWSE;
        }
    }

    pub fn recover(&mut self, peer: Slot, renewed: bool) -> bool {
        let boundary = self.peer != peer || self.recovered != 0 || self.absent;
        let clear = if boundary {
            self.lanes[RECOVERY] = Lane::default();
            ALL_FLAGS
        } else {
            STOPPED
        };
        self.flags = (self.flags & !(clear << RECOVERY)) | PENDING << RECOVERY;
        self.peer = peer;
        self.renewed = renewed;
        self.recovered = 0;
        self.absent = false;
        boundary
    }

    pub fn flags(&self) -> u32 {
        self.flags
    }

    // In priority order: reserved discovery, one notice delta, then rotating shared lanes.
    fn candidates(&self, new_round: bool) -> u8 {
        let mut allowed = 0;
        if self.budget != 0 {
            allowed = 3 & !self.used;
            if self.shared < 3 {
                allowed |= 0b11100;
            }
        }
        if self.notice == 1 {
            allowed |= 1;
        }
        let pending = self.flags | u32::from(new_round) << HELD;
        allowed & (pending & !(self.flags >> 10)) as u8
    }

    pub fn next_wake(&self, now: Token, has_rows: bool) -> Token {
        let mut mask =
            self.candidates(self.needs_round && self.round_start == self.round.len() && has_rows);
        let mut next = f64::INFINITY;
        while mask != 0 {
            let i = mask.trailing_zeros() as usize;
            mask &= mask - 1;
            next = next.min(self.lanes[i].retry_at);
        }
        next.max(now)
    }

    pub(super) fn wake(&mut self, now: Token, rows: &super::Rows) -> bool {
        let mut mask = self.candidates(false);
        let mut remaining = mask;
        while remaining != 0 {
            let i = remaining.trailing_zeros() as usize;
            let bit = 1 << i;
            remaining ^= bit;
            if self.lanes[i].retry_at > now {
                mask ^= bit;
            }
        }
        let reserved = mask & 3 & !self.used;
        let (lane, extra) = if reserved != 0 && self.budget != 0 {
            (reserved.trailing_zeros() as usize, false)
        } else if mask & 1 != 0 && self.notice == 1 {
            (DELTA, true)
        } else {
            if self.budget == 0 || self.shared == 3 {
                return false;
            }
            self.prepare_round(rows);
            mask &= 0b11000;
            if (self.flags >> HELD) & (STOPPED | PENDING) == PENDING
                && self.lanes[HELD].retry_at <= now
            {
                mask |= 1 << HELD;
            }
            if mask == 0 {
                return false;
            }
            let unused = mask & !self.used;
            if unused != 0 {
                mask = unused;
            }
            let rotated = mask & (0b11100 << self.rotation);
            if rotated != 0 {
                mask = rotated;
            }
            (mask.trailing_zeros() as usize, false)
        };
        if extra {
            self.notice = 2;
        } else {
            self.used |= 1 << lane;
            self.shared += u8::from(lane >= HELD);
            self.budget -= 1;
        }
        self.lane = lane;
        self.queued = false;
        true
    }

    pub fn round(&self) -> &[Slot] {
        &self.round[self.round_start..]
    }

    fn prepare_round(&mut self, rows: &super::Rows) {
        self.batch.clear();
        while self.round_start < self.round.len() {
            let end = (self.round_start + 50).min(self.round.len());
            for &slot in &self.round[self.round_start..end] {
                if rows.contains(slot) {
                    self.batch.push(slot);
                }
            }
            if !self.batch.is_empty() {
                break;
            }
            self.round_start = end;
        }
        if self.round_start == self.round.len() && self.needs_round {
            self.needs_round = false;
            self.round_start = 0;
            self.round.clear();
            rows.copy_slots(&mut self.round);
            self.batch
                .extend_from_slice(&self.round[..self.round.len().min(50)]);
        }
        self.flags = (self.flags & !(PENDING << HELD)) | u32::from(!self.batch.is_empty()) << HELD;
    }

    pub fn accept(&mut self, cursor: Token, done: bool, changes: &[Effect]) {
        let mut flags = 0;
        for effect in changes {
            match *effect {
                Effect::Row {
                    baseline, inserted, ..
                } => {
                    if baseline == BaselineChange::Rejected {
                        flags |= ERROR;
                    }
                    self.needs_round |= inserted || baseline == BaselineChange::Rejected;
                }
                Effect::Recovered(slot) => self.recovered = slot,
                _ => {}
            }
        }
        if self.lane == HELD {
            self.round_start = (self.round_start + 50).min(self.round.len());
            flags |= u32::from(self.round_start < self.round.len());
        } else {
            if done {
                flags |= DONE;
            }
            if self.lane == DELTA && self.notice == 1
                || self.lane == RECOVERY && !done && self.recovered == 0
            {
                flags |= PENDING;
            }
            if self.lane == RECOVERY {
                self.absent = done && self.recovered == 0;
            }
        }
        self.lanes[self.lane] = Lane {
            cursor,
            ..Lane::default()
        };
        self.flags = (self.flags & !(ALL_FLAGS << self.lane)) | flags << self.lane;
        self.status = if self.flags & (EVERY_LANE * ERROR) != 0 {
            2
        } else {
            1
        };
    }

    pub fn fail(&mut self, retry: Retry) {
        let lane = &mut self.lanes[self.lane];
        let cap = f64::from((1000 << lane.attempt.min(5)).min(30_000));
        lane.retry_at = (retry.now + retry.after.max(cap / 2.0 + retry.draw * cap / 2.0))
            .min(9_007_199_254_740_991.0);
        lane.attempt = lane.attempt.saturating_add(1);
        let flags = if retry.refused {
            ERROR | STOPPED
        } else {
            ERROR
        };
        self.flags |= flags << self.lane;
        self.status = 2;
    }
}

#[derive(Clone, Copy)]
pub struct Retry {
    pub now: Token,
    pub after: Token,
    pub draw: Token,
    pub refused: bool,
}

#[cfg(test)]
mod tests;
