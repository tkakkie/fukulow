use super::{Dimensions, array, exif};

pub(super) fn header(bytes: &[u8], length: u64) -> Option<Dimensions> {
    if bytes.get(8..12)? != b"WEBP" || u64::from(u32::from_le_bytes(array(bytes, 4)?)) + 8 != length
    {
        return None;
    }
    let first = bytes.get(12..16)?;
    let size = u32::from_le_bytes(array(bytes, 16)?);
    if first != b"VP8X" {
        if 20 + u64::from(size) + u64::from(size & 1) != length {
            return None;
        }
        let (width, height) = bitstream(first, bytes.get(20..)?, size)?;
        return Some((width, height, 1));
    }
    let flags = *bytes.get(20)?;
    if size != 10 || flags & 0xc1 != 0 || bytes.get(21..24)? != [0, 0, 0] {
        return None;
    }
    let width = le24(bytes, 24)? + 1;
    let height = le24(bytes, 27)? + 1;
    let mut offset = 30;
    let mut image = false;
    let mut animated = false;
    let mut orientation = None;
    while (offset as u64) < length {
        let kind = bytes.get(offset..offset + 4)?;
        let size = u32::from_le_bytes(array(bytes, offset + 4)?);
        let data = offset + 8;
        let end = data.checked_add(size as usize)?;
        offset = end.checked_add((size & 1) as usize)?;
        if offset as u64 > length {
            return None;
        }
        match kind {
            b"VP8 " | b"VP8L" if flags & 0x02 == 0 => {
                if bitstream(kind, bytes.get(data..)?, size)? != (width, height) {
                    return None;
                }
                image = true;
            }
            b"ANIM" if flags & 0x02 != 0 && size == 6 => animated = true,
            b"ANMF" if animated && size >= 24 => {
                let x = le24(bytes, data)? * 2;
                let y = le24(bytes, data + 3)? * 2;
                let frame_width = le24(bytes, data + 6)? + 1;
                let frame_height = le24(bytes, data + 9)? + 1;
                if x + frame_width > width
                    || y + frame_height > height
                    || *bytes.get(data + 15)? & 0xfc != 0
                    || frame_image(bytes, data + 16, end)? != (frame_width, frame_height)
                {
                    return None;
                }
                image = true;
            }
            b"EXIF" if flags & 0x08 != 0 && orientation.is_none() => {
                let exif_bytes = bytes.get(data..end)?;
                orientation = Some(exif::orientation(
                    exif_bytes.strip_prefix(b"Exif\0\0").unwrap_or(exif_bytes),
                )?);
            }
            _ => {}
        }
        if image && (flags & 0x08 == 0 || orientation.is_some()) {
            return Some((width, height, orientation.unwrap_or(1)));
        }
    }
    None
}

fn frame_image(bytes: &[u8], mut start: usize, end: usize) -> Option<(u32, u32)> {
    if bytes.get(start..start + 4)? == b"ALPH" {
        let alpha_size = u32::from_le_bytes(array(bytes, start + 4)?);
        start = (start + 8)
            .checked_add(alpha_size as usize)?
            .checked_add((alpha_size & 1) as usize)?;
    }
    if start.checked_add(8)? > end {
        return None;
    }
    let size = u32::from_le_bytes(array(bytes, start + 4)?);
    let data = start + 8;
    if data
        .checked_add(size as usize)?
        .checked_add((size & 1) as usize)?
        != end
    {
        return None;
    }
    bitstream(bytes.get(start..start + 4)?, bytes.get(data..)?, size)
}

fn le24(bytes: &[u8], offset: usize) -> Option<u32> {
    let [a, b, c] = array(bytes, offset)?;
    Some(u32::from_le_bytes([a, b, c, 0]))
}

fn bitstream(kind: &[u8], bytes: &[u8], size: u32) -> Option<(u32, u32)> {
    match kind {
        b"VP8 "
            if size > 10 && bytes.first()? & 1 == 0 && bytes.get(3..6)? == [0x9d, 0x01, 0x2a] =>
        {
            let width = u16::from_le_bytes(array(bytes, 6)?) & 0x3fff;
            let height = u16::from_le_bytes(array(bytes, 8)?) & 0x3fff;
            Some((u32::from(width), u32::from(height)))
        }
        b"VP8L" if size > 5 && bytes.first() == Some(&0x2f) => {
            let bits = u32::from_le_bytes(array(bytes, 1)?);
            (bits >> 29 == 0).then_some(((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1))
        }
        _ => None,
    }
}
