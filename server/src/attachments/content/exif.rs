use super::array;

pub(super) fn orientation(tiff: &[u8]) -> Option<u16> {
    let little = match tiff.get(..2)? {
        b"II" => true,
        b"MM" => false,
        _ => return None,
    };
    let short = |offset| {
        let bytes = array(tiff, offset)?;
        Some(if little {
            u16::from_le_bytes(bytes)
        } else {
            u16::from_be_bytes(bytes)
        })
    };
    let long = |offset| {
        let bytes = array(tiff, offset)?;
        Some(if little {
            u32::from_le_bytes(bytes)
        } else {
            u32::from_be_bytes(bytes)
        })
    };
    if short(2)? != 42 {
        return None;
    }
    let offset = usize::try_from(long(4)?).ok()?;
    if offset < 8 {
        return None;
    }
    let count = usize::from(short(offset)?);
    let start = offset.checked_add(2)?;
    let end = start.checked_add(count * 12)?;
    tiff.get(start..end.checked_add(4)?)?;
    let mut orientation = None;
    for field in (start..end).step_by(12) {
        if short(field)? == 0x0112 {
            if orientation.is_some() || short(field + 2)? != 3 || long(field + 4)? != 1 {
                return None;
            }
            let value = short(field + 8)?;
            if !(1..=8).contains(&value) {
                return None;
            }
            orientation = Some(value);
        }
    }
    Some(orientation.unwrap_or(1))
}
