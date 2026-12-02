use crate::dm_fence::{Decision, DmFence, Input, RequestKind, Token};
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

#[derive(Debug, PartialEq, Eq)]
struct InvalidFenceInput;

#[cold]
fn invalid_input(_: InvalidFenceInput) -> JsValue {
    JsValue::from_str("Invalid DM fence input")
}

fn token(value: Token) -> bool {
    (0.0..=9_007_199_254_740_991.0).contains(&value) && value.trunc() == value
}

fn flag(value: f64) -> Result<bool, InvalidFenceInput> {
    match value {
        0.0 => Ok(false),
        1.0 => Ok(true),
        _ => Err(InvalidFenceInput),
    }
}

fn decode(code: DmFenceInput, fields: &[f64]) -> Result<Input<'_>, InvalidFenceInput> {
    use DmFenceInput as Code;
    Ok(match (code, fields) {
        (Code::Boundary, &[count]) if token(count) && count <= 200.0 => {
            Input::Boundary(count as usize)
        }
        (Code::Access, &[retained, revoked]) => Input::Access {
            retained: flag(retained)?,
            revoked: flag(revoked)?,
        },
        (Code::Pause, []) => Input::Pause,
        (Code::Resume, []) => Input::Resume,
        (Code::Close, []) => Input::Close,
        (Code::Reset, []) => Input::Reset,
        (Code::StartList, []) => Input::Start(RequestKind::List),
        (Code::StartOpen, []) => Input::Start(RequestKind::Open),
        (Code::Page, &[id, count, ref rest @ ..])
            if id > 0.0 && token(id) && token(count) && count <= 50.0 && rest.len() <= 100 =>
        {
            let (rows, omitted) = rest
                .split_at_checked(count as usize)
                .ok_or(InvalidFenceInput)?;
            if omitted.len() > 50 || !rest.iter().copied().all(token) {
                return Err(InvalidFenceInput);
            }
            Input::Page { id, rows, omitted }
        }
        (Code::Opened, &[id, access]) if id > 0.0 && token(id) && token(access) => {
            Input::Opened { id, access }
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
        let effects = self.0.step(decode(code, fields).map_err(invalid_input)?);
        let mut encoded = effects.tokens;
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
