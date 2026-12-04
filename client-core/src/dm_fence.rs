//! Discovery authority for one Organization's DM list.

mod rows;
mod schedule;

use rows::Rows;
pub use rows::{Baseline, BaselineChange, Block, Entry, Slot};

use schedule::Schedule;
pub use schedule::{HELD, RECOVERY, Retry};

pub type Token = f64;
pub(crate) const MAX_TOKEN: Token = 9_007_199_254_740_991.0;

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
    View,
    Demand {
        replace: Option<&'a [Slot]>,
        periodic: bool,
        notice: bool,
    },
    Browse,
    Recover(Slot, bool),
    Wake(Token),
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
    StartOpen,
    Page {
        id: Token,
        entries: &'a [Entry],
        cursor: Token,
        done: bool,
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
        retry: Option<Retry>,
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
    schedule: Schedule,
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
            schedule: Schedule::default(),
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

    pub fn next_wake(&self, now: Token) -> Token {
        if self.closed || self.paused || self.list.is_some() {
            return f64::INFINITY;
        }
        self.schedule.next_wake(now, !self.rows.is_empty())
    }

    pub fn paused(&self) -> bool {
        self.paused
    }

    pub fn schedule(&self) -> &Schedule {
        &self.schedule
    }

    fn close(&mut self) {
        self.closed = true;
        self.list = None;
        self.open = None;
    }

    fn issue_request(&mut self, kind: RequestKind) -> Effects {
        let id = self.next_token();
        *self.request(kind) = Some(Request {
            id,
            generation: self.generation,
        });
        Effects {
            ticket: id,
            ..Effects::new(Decision::Apply)
        }
    }

    pub fn step(&mut self, input: Input<'_>) -> Effects {
        use Decision::*;
        if self.closed {
            return Effects::new(Ignore);
        }
        match input {
            Input::View => Effects::new(Apply),
            Input::Demand {
                replace,
                periodic,
                notice,
            } => {
                let mut effects = Effects::new(Apply);
                if let Some(slots) = replace {
                    self.generation += 1.0;
                    self.rows
                        .invalidate(slots, &mut self.serial, &mut effects.changes);
                }
                self.schedule.demand(periodic, notice, self.list.is_some());
                effects
            }
            Input::Browse => {
                self.schedule.browse();
                Effects::new(Apply)
            }
            Input::Recover(peer, renewed) => {
                if self.schedule.recover(peer, renewed) {
                    self.generation += 1.0;
                }
                Effects::new(Apply)
            }
            Input::Wake(now) => {
                if self.paused || self.list.is_some() || !self.schedule.wake(now, &self.rows) {
                    return Effects::new(Ignore);
                }
                self.issue_request(RequestKind::List)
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
                self.schedule.demand(false, false, self.list.is_some());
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
                self.schedule.queued = false;
                Effects::new(Apply)
            }
            Input::Resume => {
                self.paused = false;
                self.generation += 1.0;
                self.schedule.demand(false, false, self.list.is_some());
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
                self.schedule = Schedule::default();
                let mut effects = Effects::new(Reset);
                self.rows.reset(&mut effects.changes);
                effects
            }
            Input::StartOpen => {
                if self.open.is_some() {
                    return Effects::new(Ignore);
                }
                self.issue_request(RequestKind::Open)
            }
            Input::Page {
                id,
                entries,
                cursor,
                done,
            } => {
                let Some(request) = self.take(RequestKind::List, id) else {
                    return Effects::new(Ignore);
                };
                if !self.current(request) {
                    self.schedule.queued = true;
                    return Effects::new(Stale);
                }
                let mut effects = Effects::new(Apply);
                let schedule = &mut self.schedule;
                let held = if schedule.lane == HELD {
                    &schedule.batch[..]
                } else {
                    &[]
                };
                let recovery = if schedule.lane == RECOVERY {
                    (schedule.peer, schedule.renewed)
                } else {
                    (0, false)
                };
                self.rows.page(
                    id,
                    entries,
                    held,
                    recovery,
                    &mut self.serial,
                    &mut effects.changes,
                );
                schedule.accept(
                    if schedule.lane == HELD { 0.0 } else { cursor },
                    done,
                    &effects.changes,
                );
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
                self.schedule.needs_round = true;
                self.rows
                    .opened(entry, renewed, &mut self.serial, &mut effects.changes);
                effects
            }
            Input::Failed {
                kind,
                id,
                terminal,
                retry,
            } => {
                // A boundary can stale the data while leaving its attempt live. Retirement clears
                // that slot. Account-wide 401 reporting is handled by the session owner.
                if self.take(kind, id).is_none() {
                    return Effects::new(Ignore);
                }
                if let Some(retry) = retry {
                    self.schedule.fail(retry);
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
