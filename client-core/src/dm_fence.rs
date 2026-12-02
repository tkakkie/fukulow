//! Request authority for one Organization's DM discovery controller.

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
    Boundary(usize),
    Access {
        retained: bool,
        revoked: bool,
    },
    Pause,
    Resume,
    Close,
    Reset,
    Start(RequestKind),
    Page {
        id: Token,
        rows: &'a [Token],
        omitted: &'a [Token],
    },
    Opened {
        id: Token,
        access: Token,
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

pub struct Effects {
    pub decision: Decision,
    pub tokens: Vec<Token>,
}

impl Effects {
    fn new(decision: Decision) -> Self {
        Self {
            decision,
            tokens: Vec::new(),
        }
    }

    fn one(decision: Decision, token: Token) -> Self {
        Self {
            decision,
            tokens: vec![token],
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
            Input::Boundary(replace) => {
                self.generation += 1.0;
                let mut effects = Effects::new(Apply);
                for _ in 0..replace {
                    effects.tokens.push(self.next_token());
                }
                effects
            }
            Input::Access { retained, revoked } => {
                self.generation += 1.0;
                if revoked {
                    Effects::new(Drop)
                } else if retained {
                    Effects::one(Apply, self.next_token())
                } else {
                    Effects::new(Ignore)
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
                Effects::new(Reset)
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
                Effects::one(Apply, id)
            }
            Input::Page { id, rows, omitted } => {
                let Some(request) = self.take(RequestKind::List, id) else {
                    return Effects::new(Ignore);
                };
                if !self.current(request) {
                    return Effects::new(Stale);
                }
                let mut effects = Effects::new(Apply);
                // A retained row is covered only if its grant lifetime predates the request.
                for &access in rows {
                    let token = if access == 0.0 {
                        self.next_token()
                    } else if access < id {
                        access
                    } else {
                        0.0
                    };
                    effects.tokens.push(token);
                }
                for &access in omitted {
                    effects.tokens.push(if access > 0.0 && access < id {
                        1.0
                    } else {
                        0.0
                    });
                }
                effects
            }
            Input::Opened { id, access } => {
                let Some(request) = self.take(RequestKind::Open, id) else {
                    return Effects::new(Ignore);
                };
                if !self.current(request) {
                    return Effects::new(Stale);
                }
                let access = if access == 0.0 {
                    self.next_token()
                } else {
                    access
                };
                Effects::one(Apply, access)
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
