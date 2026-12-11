use super::{Dimensions, array, exif};

pub(super) fn header(bytes: &[u8], length: u64) -> Option<Dimensions> {
    let mut offset = 2;
    let mut dimensions = None;
    let mut orientation = None;
    loop {
        if *bytes.get(offset)? != 0xff {
            return None;
        }
        while *bytes.get(offset)? == 0xff {
            offset += 1;
        }
        let marker = *bytes.get(offset)?;
        offset += 1;
        if !(0xc0..=0xfe).contains(&marker) || (0xd0..=0xd9).contains(&marker) {
            return None;
        }
        let size = usize::from(u16::from_be_bytes(array(bytes, offset)?));
        let end = offset.checked_add(size)?;
        let segment = bytes.get(offset + 2..end)?;
        match marker {
            0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf => {
                let components = usize::from(*segment.get(5)?);
                if dimensions.is_some()
                    || components == 0
                    || segment.len() != 6 + 3 * components
                    || !matches!(segment[0], 8 | 12 | 16)
                {
                    return None;
                }
                let height = u32::from(u16::from_be_bytes(array(segment, 1)?));
                let width = u32::from(u16::from_be_bytes(array(segment, 3)?));
                dimensions = Some((width, height));
            }
            0xda => {
                let (width, height) = dimensions?;
                let components = usize::from(*segment.first()?);
                if components == 0 || segment.len() != 4 + 2 * components || length <= end as u64 {
                    return None;
                }
                return Some((width, height, orientation.unwrap_or(1)));
            }
            0xe1 if segment.starts_with(b"Exif\0\0") => {
                if orientation.is_some() {
                    return None;
                }
                orientation = Some(exif::orientation(segment.get(6..)?)?);
            }
            _ => {}
        }
        offset = end;
    }
}
