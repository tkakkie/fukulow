//! Bounded numeric bridge for DM discovery transitions.

use crate::dm_fence::{
    Baseline, BaselineChange, Block, Decision, DmFence, Effect, HELD, Input, MAX_TOKEN,
    RequestKind, Retry, Slot, Token,
};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
#[derive(Clone, Copy)]
pub enum DmFenceInput {
    Demand,
    Access,
    Pause,
    Resume,
    Close,
    Reset,
    Wake,
    StartOpen,
    Page,
    Opened,
    ListFailed,
    OpenFailed,
    Select,
    PeerRefusal,
    Browse,
    Recover,
    View,
}

#[wasm_bindgen]
pub enum DmFenceDecision {
    Ignore,
    Stale,
    Apply,
    Drop,
    Close,
    Reset,
}

#[wasm_bindgen]
pub enum DmRowEffect {
    Row,
    Select,
    Invalidate,
    Drop,
    Block,
    Recovered,
}

#[wasm_bindgen]
pub enum DmBaselineChange {
    Absent,
    Replace,
    Merge,
    Rejected,
}

#[derive(Debug, PartialEq, Eq)]
struct InvalidFenceInput;

const DRAW_SCALE: f64 = (1_u64 << 52) as f64;

#[cold]
fn invalid_input(_: InvalidFenceInput) -> JsValue {
    JsValue::from_str("Invalid DM fence input")
}

fn token(value: Token) -> bool {
    (0.0..=MAX_TOKEN).contains(&value) && value.trunc() == value
}

fn slot(value: f64) -> Result<Slot, InvalidFenceInput> {
    if value > 0.0 && value <= f64::from(Slot::MAX) && token(value) {
        Ok(value as Slot)
    } else {
        Err(InvalidFenceInput)
    }
}

fn flag(value: f64) -> Result<bool, InvalidFenceInput> {
    match value {
        0.0 => Ok(false),
        1.0 => Ok(true),
        _ => Err(InvalidFenceInput),
    }
}

#[inline(never)]
fn request_id(value: Token) -> bool {
    value > 0.0 && token(value)
}

fn entry(
    &[id, active, peer, as_of, read, unread, main, mention]: &[f64; 8],
) -> Result<crate::dm_fence::Entry, InvalidFenceInput> {
    let baseline = if as_of == -1.0 && [read, unread, main, mention] == [0.0; 4] {
        None
    } else {
        if ![as_of, read, unread, main, mention].into_iter().all(token) {
            return Err(InvalidFenceInput);
        }
        Some(Baseline {
            as_of,
            read,
            unread,
            main,
            mention,
        })
    };
    Ok(crate::dm_fence::Entry {
        slot: slot(id)?,
        active: flag(active)?,
        baseline,
        peer: if peer == 0.0 { 0 } else { slot(peer)? },
    })
}

fn decode<'a>(
    code: DmFenceInput,
    fields: &[f64],
    entries: &'a mut Vec<crate::dm_fence::Entry>,
    slots: &'a mut Vec<Slot>,
) -> Result<Input<'a>, InvalidFenceInput> {
    use DmFenceInput as Code;
    Ok(match (code, fields) {
        (Code::Demand, &[boundary, periodic, notice, ref ids @ ..])
            if ids.len() <= 200 && (boundary == 1.0 || ids.is_empty()) =>
        {
            for &id in ids {
                slots.push(slot(id)?);
            }
            Input::Demand {
                replace: flag(boundary)?.then_some(&slots[..]),
                periodic: flag(periodic)?,
                notice: flag(notice)?,
            }
        }
        (Code::View, []) => Input::View,
        (Code::Browse, []) => Input::Browse,
        (Code::Recover, &[peer, renewed]) => Input::Recover(slot(peer)?, flag(renewed)?),
        (Code::Wake, &[now]) if token(now) => Input::Wake(now),
        (Code::Access, &[id, revoked]) => Input::Access {
            slot: slot(id)?,
            revoked: flag(revoked)?,
        },
        (Code::Select, &[id]) => Input::Select(if id == 0.0 { 0 } else { slot(id)? }),
        (Code::PeerRefusal, &[id, block]) => Input::PeerRefusal(
            slot(id)?,
            match block {
                1.0 => Block::Deactivated,
                2.0 => Block::AccessLapsed,
                _ => return Err(InvalidFenceInput),
            },
        ),
        (Code::Pause, []) => Input::Pause,
        (Code::Resume, []) => Input::Resume,
        (Code::Close, []) => Input::Close,
        (Code::Reset, []) => Input::Reset,
        (Code::StartOpen, []) => Input::StartOpen,
        (Code::Page, &[id, cursor, done, ref rows @ ..])
            if request_id(id) && token(cursor) && rows.len() <= 50 * 8 =>
        {
            let (rows, partial) = rows.as_chunks::<8>();
            if !partial.is_empty() {
                return Err(InvalidFenceInput);
            }
            for fields in rows {
                entries.push(entry(fields)?);
            }
            Input::Page {
                id,
                entries,
                cursor,
                done: flag(done)?,
            }
        }
        (Code::Opened, &[id, renewed, ref row @ ..]) if request_id(id) => {
            let entry = entry(row.try_into().map_err(|_| InvalidFenceInput)?)?;
            if entry.baseline.is_none() || entry.peer != 0 {
                return Err(InvalidFenceInput);
            }
            Input::Opened {
                id,
                entry,
                renewed: flag(renewed)?,
            }
        }
        (Code::OpenFailed, &[id, terminal]) if request_id(id) => Input::Failed {
            kind: RequestKind::Open,
            id,
            terminal: flag(terminal)?,
            retry: None,
        },
        (Code::ListFailed, &[id, terminal, refused, now, after, draw])
            if request_id(id)
                && token(now)
                && token(after)
                && token(draw)
                && draw <= DRAW_SCALE =>
        {
            Input::Failed {
                kind: RequestKind::List,
                id,
                terminal: flag(terminal)?,
                retry: Some(Retry {
                    now,
                    after,
                    draw: draw / DRAW_SCALE,
                    refused: flag(refused)?,
                }),
            }
        }
        _ => return Err(InvalidFenceInput),
    })
}

#[wasm_bindgen]
pub struct WasmDmFence(DmFence);

#[wasm_bindgen]
impl WasmDmFence {
    #[wasm_bindgen(constructor)]
    pub fn new(paused: bool) -> Self {
        Self(DmFence::new(paused))
    }

    pub fn next_wake(&self, now: f64) -> Result<f64, JsValue> {
        if !token(now) {
            return Err(invalid_input(InvalidFenceInput));
        }
        Ok(self.0.next_wake(now))
    }

    pub fn step(&mut self, code: DmFenceInput, fields: &[f64]) -> Result<Vec<f64>, JsValue> {
        let mut entries = Vec::new();
        let mut slots = Vec::new();
        let effects = self
            .0
            .step(decode(code, fields, &mut entries, &mut slots).map_err(invalid_input)?);
        let schedule = self.0.schedule();
        let batch =
            if matches!(code, DmFenceInput::Wake) && effects.ticket != 0.0 && schedule.lane == HELD
            {
                &schedule.batch[..]
            } else {
                &[]
            };
        let mut encoded = vec![effects.ticket, schedule.lane as f64, batch.len() as f64];
        encoded.extend(batch.iter().copied().map(f64::from));
        encoded.push(schedule.round().len() as f64);
        encoded.extend(schedule.round().iter().copied().map(f64::from));
        encoded.extend_from_slice(&[
            f64::from(schedule.peer),
            f64::from(schedule.recovered),
            f64::from(schedule.absent),
            f64::from(schedule.queued),
            f64::from(self.0.paused()),
            f64::from(schedule.status),
            f64::from(schedule.budget),
            f64::from(schedule.notice),
            f64::from(schedule.flags()),
        ]);
        for lane in &schedule.lanes {
            encoded.extend_from_slice(&[lane.cursor, lane.retry_at, f64::from(lane.attempt)]);
        }
        use DmRowEffect as Tag;
        for effect in effects.changes {
            let (tag, value) = match effect {
                Effect::Row {
                    offset, baseline, ..
                } => {
                    use DmBaselineChange as Change;
                    let baseline = match baseline {
                        BaselineChange::Absent => Change::Absent,
                        BaselineChange::Replace => Change::Replace,
                        BaselineChange::Merge => Change::Merge,
                        BaselineChange::Rejected => Change::Rejected,
                    };
                    encoded.extend_from_slice(&[
                        Tag::Row as u8 as f64,
                        offset as f64,
                        baseline as u8 as f64,
                    ]);
                    continue;
                }
                Effect::Block(slot, block) => {
                    encoded.extend_from_slice(&[
                        Tag::Block as u8 as f64,
                        f64::from(slot),
                        block.map_or(0, |block| block as u8) as f64,
                    ]);
                    continue;
                }
                Effect::Select(slot) => (Tag::Select, slot),
                Effect::Invalidate(slot) => (Tag::Invalidate, slot),
                Effect::Drop(slot) => (Tag::Drop, slot),
                Effect::Recovered(slot) => (Tag::Recovered, slot),
            };
            encoded.extend_from_slice(&[tag as u8 as f64, f64::from(value)]);
        }
        use DmFenceDecision as Code;
        let decision = match effects.decision {
            Decision::Ignore => Code::Ignore,
            Decision::Stale => Code::Stale,
            Decision::Apply => Code::Apply,
            Decision::Drop => Code::Drop,
            Decision::Close => Code::Close,
            Decision::Reset => Code::Reset,
        };
        encoded.push(f64::from(decision as u8));
        Ok(encoded)
    }
}

#[cfg(test)]
mod tests;
