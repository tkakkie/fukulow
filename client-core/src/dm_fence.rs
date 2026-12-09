//! Discovery authority for one Organization's DM list.

mod rows;

use rows::Rows;
pub use rows::{Baseline, BaselineChange, Block, Entry, Recovery, Slot};

pub type Token = f64;

#[derive(Clone, Copy)]
pub enum RequestKind {
    List,
    Open,
}

#[derive(Clone, Copy)]
struct Request {
    id: Token,
    generation: Token,
}

pub enum Input<'a> {
    Boundary(&'a [Slot]),
    Select(Slot),
    PeerRefusal(Slot, Block),
    Access {
        slot: Slot,
        revoked: bool,
    },
    Pause,
    Resume,
    Close,
    Reset,
    Start(RequestKind),
    Page {
        id: Token,
        entries: &'a [Entry],
        held: &'a [Slot],
    },
    Opened {
        id: Token,
        entry: Entry,
        renewed: bool,
    },
    Failed {
        kind: RequestKind,
        id: Token,
        terminal: bool,
    },
}

#[derive(Debug, PartialEq, Eq)]
pub enum Decision {
    Ignore,
    Stale,
    Apply,
    Drop,
    Close,
    Reset,
}

#[derive(Debug, PartialEq)]
pub enum Effect {
    Row {
        offset: usize,
        baseline: BaselineChange,
        inserted: bool,
    },
    Select(Slot),
    Invalidate(Slot),
    Drop(Slot),
    Block(Slot, Option<Block>),
    Recovered(Slot),
}

pub struct Effects {
    pub decision: Decision,
    pub ticket: Token,
    pub changes: Vec<Effect>,
}

impl Effects {
    fn new(decision: Decision) -> Self {
        Self {
            decision,
            ticket: 0.0,
            changes: Vec::new(),
        }
    }
}

pub struct DmFence {
    generation: Token,
    serial: Token,
    list: Option<Request>,
    open: Option<Request>,
    paused: bool,
    closed: bool,
    rows: Rows,
}

impl DmFence {
    pub fn new(paused: bool) -> Self {
        Self {
            generation: 0.0,
            serial: 0.0,
            list: None,
            open: None,
            paused,
            closed: false,
            rows: Rows::default(),
        }
    }

    fn next_token(&mut self) -> Token {
        self.serial += 1.0;
        self.serial
    }

    fn request(&mut self, kind: RequestKind) -> &mut Option<Request> {
        match kind {
            RequestKind::List => &mut self.list,
            RequestKind::Open => &mut self.open,
        }
    }

    fn take(&mut self, kind: RequestKind, id: Token) -> Option<Request> {
        let slot = self.request(kind);
        if slot.is_some_and(|request| request.id == id) {
            return slot.take();
        }
        None
    }

    fn current(&self, request: Request) -> bool {
        request.generation == self.generation && !self.paused
    }

    fn close(&mut self) {
        self.closed = true;
        self.list = None;
        self.open = None;
    }

    pub fn step(&mut self, input: Input<'_>) -> Effects {
        use Decision::*;
        if self.closed {
            return Effects::new(Ignore);
        }
        match input {
            Input::Boundary(slots) => {
                self.generation += 1.0;
                let mut effects = Effects::new(Apply);
                self.rows
                    .invalidate(slots, &mut self.serial, &mut effects.changes);
                effects
            }
            Input::Select(slot) => {
                let mut effects = Effects::new(Apply);
                effects.changes.push(self.rows.select(slot));
                effects
            }
            Input::PeerRefusal(slot, block) => {
                let mut effects = Effects::new(Apply);
                self.rows.refuse(slot, block, &mut effects.changes);
                effects
            }
            Input::Access { slot, revoked } => {
                self.generation += 1.0;
                if revoked {
                    let mut effects = Effects::new(Drop);
                    self.rows.drop(slot, &mut effects.changes);
                    effects
                } else {
                    let mut effects = Effects::new(Apply);
                    self.rows
                        .invalidate(&[slot], &mut self.serial, &mut effects.changes);
                    effects
                }
            }
            Input::Pause => {
                self.paused = true;
                self.generation += 1.0;
                self.list = None;
                Effects::new(Apply)
            }
            Input::Resume => {
                self.paused = false;
                self.generation += 1.0;
                Effects::new(Apply)
            }
            Input::Close => {
                self.close();
                Effects::new(Close)
            }
            Input::Reset => {
                self.paused = true;
                self.generation += 1.0;
                self.list = None;
                self.open = None;
                let mut effects = Effects::new(Reset);
                self.rows.reset(&mut effects.changes);
                effects
            }
            Input::Start(kind) => {
                if (matches!(kind, RequestKind::List) && self.paused)
                    || self.request(kind).is_some()
                {
                    return Effects::new(Ignore);
                }
                let id = self.next_token();
                *self.request(kind) = Some(Request {
                    id,
                    generation: self.generation,
                });
                Effects {
                    ticket: id,
                    ..Effects::new(Apply)
                }
            }
            Input::Page { id, entries, held } => {
                let Some(request) = self.take(RequestKind::List, id) else {
                    return Effects::new(Ignore);
                };
                if !self.current(request) {
                    return Effects::new(Stale);
                }
                let mut effects = Effects::new(Apply);
                self.rows
                    .page(id, entries, held, &mut self.serial, &mut effects.changes);
                effects
            }
            Input::Opened { id, entry, renewed } => {
                let Some(request) = self.take(RequestKind::Open, id) else {
                    return Effects::new(Ignore);
                };
                if !self.current(request) {
                    return Effects::new(Stale);
                }
                let mut effects = Effects::new(Apply);
                self.rows
                    .opened(entry, renewed, &mut self.serial, &mut effects.changes);
                effects
            }
            Input::Failed { kind, id, terminal } => {
                // A boundary can stale the data while leaving its attempt live. Retirement clears
                // that slot. Account-wide 401 reporting is handled by the session owner.
                if self.take(kind, id).is_none() {
                    return Effects::new(Ignore);
                }
                if terminal {
                    self.close();
                    Effects::new(Close)
                } else {
                    Effects::new(Apply)
                }
            }
        }
    }
}

#[cfg(test)]
mod tests;
