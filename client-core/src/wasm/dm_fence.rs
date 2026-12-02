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

#[cfg(test)]
mod tests {
    use super::{DmFenceInput as Code, decode};

    #[test]
    fn rejects_out_of_range_counts_and_mismatched_lengths() {
        assert!(decode(Code::Boundary, &[201.0]).is_err());
        let mut page = [0.0; 103];
        page[0] = 1.0;
        page[1] = 51.0;
        assert!(decode(Code::Page, &page[..53]).is_err());
        page[1] = 50.0;
        assert!(decode(Code::Page, &page[..102]).is_ok());
        assert!(decode(Code::Page, &page).is_err());
        page[1] = 49.0;
        assert!(decode(Code::Page, &page[..102]).is_err());
        assert!(decode(Code::Page, &[1.0, 2.0, 0.0]).is_err());
        assert!(decode(Code::Boundary, &[]).is_err());
        assert!(decode(Code::Opened, &[1.0, 0.0, 0.0]).is_err());
    }

    #[test]
    fn rejects_invalid_tokens_and_zero_request_ids() {
        for invalid in [f64::NAN, 0.5, -1.0, 9_007_199_254_740_992.0] {
            assert!(decode(Code::Page, &[invalid, 0.0]).is_err());
            assert!(decode(Code::Page, &[1.0, invalid]).is_err());
            assert!(decode(Code::Page, &[1.0, 1.0, invalid]).is_err());
            assert!(decode(Code::Page, &[1.0, 0.0, invalid]).is_err());
            assert!(decode(Code::Opened, &[1.0, invalid]).is_err());
        }
        assert!(decode(Code::Page, &[0.0, 0.0]).is_err());
        assert!(decode(Code::Opened, &[0.0, 0.0]).is_err());
        assert!(decode(Code::ListFailed, &[0.0, 0.0]).is_err());
        assert!(decode(Code::OpenFailed, &[0.0, 0.0]).is_err());
    }

    #[test]
    fn rejects_invalid_flags() {
        for invalid in [f64::NAN, 0.5, -1.0, 2.0] {
            assert!(decode(Code::Access, &[invalid, 0.0]).is_err());
            assert!(decode(Code::Access, &[0.0, invalid]).is_err());
            assert!(decode(Code::ListFailed, &[1.0, invalid]).is_err());
            assert!(decode(Code::OpenFailed, &[1.0, invalid]).is_err());
        }
    }
}
