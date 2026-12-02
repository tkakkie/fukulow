//! Bounded numeric bridge for DM discovery transitions.

use crate::dm_fence::{
    Baseline, BaselineChange, Block, Decision, DmFence, Effect, Input, Recovery, RequestKind, Slot,
    Token,
};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
#[derive(Clone, Copy)]
pub enum DmFenceInput {
    Boundary,
    Access,
    Pause,
    Resume,
    Close,
    Reset,
    StartList,
    StartOpen,
    Page,
    Opened,
    ListFailed,
    OpenFailed,
    Select,
    PeerRefusal,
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

#[cold]
fn invalid_input(_: InvalidFenceInput) -> JsValue {
    JsValue::from_str("Invalid DM fence input")
}

fn token(value: Token) -> bool {
    (0.0..=9_007_199_254_740_991.0).contains(&value) && value.trunc() == value
}

fn slot(value: f64) -> Result<Slot, InvalidFenceInput> {
    if (1.0..=f64::from(Slot::MAX)).contains(&value) && value.trunc() == value {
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

fn entry(fields: &[f64]) -> Result<crate::dm_fence::Entry, InvalidFenceInput> {
    let &[id, active, recovery, as_of, read, unread, main, mention] = fields else {
        return Err(InvalidFenceInput);
    };
    let baseline = if as_of == -1.0 && [read, unread, main, mention] == [0.0; 4] {
        None
    } else {
        if ![as_of, read, unread, main, mention]
            .iter()
            .all(|&value| value.is_finite() && value >= 0.0 && value.trunc() == value)
        {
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
        recovery: match recovery {
            0.0 => Recovery::None,
            1.0 => Recovery::Match,
            2.0 => Recovery::Renewed,
            _ => return Err(InvalidFenceInput),
        },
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
        (Code::Boundary, fields) if fields.len() <= 200 => {
            for &id in fields {
                slots.push(slot(id)?);
            }
            Input::Boundary(slots)
        }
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
        (Code::StartList, []) => Input::Start(RequestKind::List),
        (Code::StartOpen, []) => Input::Start(RequestKind::Open),
        (Code::Page, &[id, count, ref rest @ ..])
            if id > 0.0 && token(id) && token(count) && count <= 50.0 =>
        {
            let (rows, held) = rest
                .split_at_checked(count as usize * 8)
                .ok_or(InvalidFenceInput)?;
            if held.len() > 50 {
                return Err(InvalidFenceInput);
            }
            let (rows, _) = rows.as_chunks::<8>();
            for fields in rows {
                entries.push(entry(fields)?);
            }
            for &id in held {
                slots.push(slot(id)?);
            }
            Input::Page {
                id,
                entries,
                held: slots,
            }
        }
        (Code::Opened, &[id, renewed, ref row @ ..]) if id > 0.0 && token(id) => {
            let entry = entry(row)?;
            if entry.baseline.is_none() || entry.recovery != Recovery::None {
                return Err(InvalidFenceInput);
            }
            Input::Opened {
                id,
                entry,
                renewed: flag(renewed)?,
            }
        }
        (Code::ListFailed | Code::OpenFailed, &[id, terminal]) if id > 0.0 && token(id) => {
            Input::Failed {
                kind: if matches!(code, Code::ListFailed) {
                    RequestKind::List
                } else {
                    RequestKind::Open
                },
                id,
                terminal: flag(terminal)?,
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

    pub fn step(&mut self, code: DmFenceInput, fields: &[f64]) -> Result<Vec<f64>, JsValue> {
        let mut entries = Vec::new();
        let mut slots = Vec::new();
        let effects = self
            .0
            .step(decode(code, fields, &mut entries, &mut slots).map_err(invalid_input)?);
        let mut encoded = Vec::new();
        if effects.ticket != 0.0 {
            encoded.push(effects.ticket);
        }
        use DmRowEffect as Tag;
        for effect in effects.changes {
            let (tag, value) = match effect {
                Effect::Row {
                    offset,
                    baseline,
                    inserted,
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
                        f64::from(inserted),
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
