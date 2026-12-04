//! Retained DM rows and their access-scoped baselines.

use super::{Effect, Token};

pub type Slot = u32;

#[derive(Clone, Copy)]
pub struct Baseline {
    pub as_of: f64,
    pub read: f64,
    pub unread: f64,
    pub main: f64,
    pub mention: f64,
}

impl Baseline {
    /// P8 compares whole tuples. At equal positions, no count may increase.
    fn accepts(self, next: Self) -> bool {
        next.as_of > self.as_of
            || (next.as_of == self.as_of
                && (next.read > self.read
                    || (next.read == self.read
                        && next.unread <= self.unread
                        && next.main <= self.main
                        && next.mention <= self.mention)))
    }
}

#[derive(Clone, Copy)]
pub struct Entry {
    pub slot: Slot,
    pub active: bool,
    pub baseline: Option<Baseline>,
    pub peer: Slot,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Block {
    Deactivated = 1,
    AccessLapsed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum BaselineChange {
    Absent,
    Replace,
    Merge,
    Rejected,
}

struct Row {
    slot: Slot,
    access: Token,
    used: Token,
    baseline: Option<Baseline>,
}

#[derive(Default)]
pub(super) struct Rows {
    rows: Vec<Row>,
    blocks: Vec<(Slot, Block)>,
    selected: Slot,
    clock: Token,
}

impl Rows {
    fn index(&self, slot: Slot) -> Option<usize> {
        self.rows.iter().position(|row| row.slot == slot)
    }

    pub(super) fn is_empty(&self) -> bool {
        self.rows.is_empty()
    }

    pub(super) fn copy_slots(&self, slots: &mut Vec<Slot>) {
        slots.reserve(self.rows.len());
        for row in &self.rows {
            slots.push(row.slot);
        }
    }

    pub(super) fn contains(&self, slot: Slot) -> bool {
        self.index(slot).is_some()
    }

    pub fn select(&mut self, slot: Slot) -> Effect {
        self.selected = slot;
        if let Some(index) = self.index(slot) {
            self.clock += 1.0;
            self.rows[index].used = self.clock;
        }
        Effect::Select(slot)
    }

    pub fn refuse(&mut self, slot: Slot, block: Block, effects: &mut Vec<Effect>) {
        if self.selected == slot || self.index(slot).is_some() {
            if let Some(entry) = self.blocks.iter_mut().find(|entry| entry.0 == slot) {
                entry.1 = block;
            } else {
                self.blocks.push((slot, block));
            }
            effects.push(Effect::Block(slot, Some(block)));
        }
    }

    fn clear_block(&mut self, slot: Slot, deactivated_only: bool) -> bool {
        let before = self.blocks.len();
        self.blocks
            .retain(|&(id, block)| id != slot || (deactivated_only && block != Block::Deactivated));
        self.blocks.len() != before
    }

    pub fn drop(&mut self, slot: Slot, effects: &mut Vec<Effect>) {
        if let Some(index) = self.index(slot) {
            self.rows.remove(index);
        }
        self.clear_block(slot, false);
        effects.push(Effect::Drop(slot));
    }

    pub fn reset(&mut self, effects: &mut Vec<Effect>) {
        for row in self.rows.drain(..) {
            effects.push(Effect::Drop(row.slot));
        }
        self.blocks.clear();
        self.clock = 0.0;
    }

    pub fn invalidate(&mut self, slots: &[Slot], serial: &mut Token, effects: &mut Vec<Effect>) {
        for row in &mut self.rows {
            if slots.contains(&row.slot) {
                *serial += 1.0;
                row.access = *serial;
                row.baseline = None;
                effects.push(Effect::Invalidate(row.slot));
            }
        }
    }

    pub fn page(
        &mut self,
        id: Token,
        entries: &[Entry],
        held: &[Slot],
        recovery: (Slot, bool),
        serial: &mut Token,
        effects: &mut Vec<Effect>,
    ) {
        for (offset, &entry) in entries.iter().enumerate() {
            let index = self.index(entry.slot);
            if recovery.0 != 0 && entry.peer == recovery.0 {
                // Match authorized recovery before eviction and independently of row freshness.
                self.selected = entry.slot;
                effects.push(Effect::Recovered(entry.slot));
                if recovery.1 && entry.active && self.clear_block(entry.slot, false) {
                    effects.push(Effect::Block(entry.slot, None));
                }
            }
            if index.is_some_and(|index| self.rows[index].access >= id) {
                continue;
            }
            if entry.active && self.clear_block(entry.slot, true) {
                effects.push(Effect::Block(entry.slot, None));
            }
            effects.push(self.accept(entry, index, offset, serial));
        }
        for &slot in held {
            if !entries.iter().any(|entry| entry.slot == slot)
                && self
                    .index(slot)
                    .is_some_and(|index| self.rows[index].access < id)
            {
                self.drop(slot, effects);
            }
        }
        self.trim(effects);
    }

    pub fn opened(
        &mut self,
        entry: Entry,
        renewed: bool,
        serial: &mut Token,
        effects: &mut Vec<Effect>,
    ) {
        effects.push(self.accept(entry, self.index(entry.slot), 0, serial));
        self.selected = entry.slot;
        effects.push(Effect::Select(entry.slot));
        if renewed && self.clear_block(entry.slot, false) {
            effects.push(Effect::Block(entry.slot, None));
        }
        self.trim(effects);
    }

    fn accept(
        &mut self,
        entry: Entry,
        index: Option<usize>,
        offset: usize,
        serial: &mut Token,
    ) -> Effect {
        let inserted = index.is_none();
        let index = index.unwrap_or_else(|| {
            *serial += 1.0;
            self.clock += 1.0;
            self.rows.push(Row {
                slot: entry.slot,
                access: *serial,
                used: self.clock,
                baseline: None,
            });
            self.rows.len() - 1
        });
        let row = &mut self.rows[index];
        let baseline = match entry.baseline {
            None => BaselineChange::Absent,
            Some(next) => match row.baseline {
                Some(old) if !old.accepts(next) => BaselineChange::Rejected,
                old => {
                    row.baseline = Some(next);
                    if old.is_none() {
                        BaselineChange::Replace
                    } else {
                        BaselineChange::Merge
                    }
                }
            },
        };
        Effect::Row {
            offset,
            baseline,
            inserted,
        }
    }

    fn trim(&mut self, effects: &mut Vec<Effect>) {
        while self.rows.len() > 200 {
            let mut victim = None::<&Row>;
            for row in &self.rows {
                if row.slot != self.selected && victim.is_none_or(|old| row.used < old.used) {
                    victim = Some(row);
                }
            }
            let Some(row) = victim else { return };
            self.drop(row.slot, effects);
        }
    }
}
