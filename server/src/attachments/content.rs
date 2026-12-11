mod exif;
mod jpeg;
mod webp;

pub(super) const HEADER_BYTES: usize = 64 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Image {
    pub media_type: &'static str,
    pub width: u32,
    pub height: u32,
}

pub(super) fn detect(prefix: &[u8], length: u64) -> Option<Image> {
    let (media_type, (mut width, mut height, orientation)) =
        if prefix.starts_with(b"\x89PNG\r\n\x1a\n") {
            ("image/png", png(prefix, length)?)
        } else if prefix.starts_with(b"\xff\xd8") {
            ("image/jpeg", jpeg::header(prefix, length)?)
        } else if prefix.starts_with(b"GIF87a") || prefix.starts_with(b"GIF89a") {
            ("image/gif", gif(prefix, length)?)
        } else if prefix.starts_with(b"RIFF") {
            ("image/webp", webp::header(prefix, length)?)
        } else {
            return None;
        };
    if (5..=8).contains(&orientation) {
        (width, height) = (height, width);
    }
    if !(1..=16_384).contains(&width)
        || !(1..=16_384).contains(&height)
        || width * height > 40_000_000
    {
        return None;
    }
    Some(Image {
        media_type,
        width,
        height,
    })
}

type Dimensions = (u32, u32, u16);

fn png(bytes: &[u8], length: u64) -> Option<Dimensions> {
    if bytes.get(8..16)? != b"\0\0\0\rIHDR" {
        return None;
    }
    let ihdr = bytes.get(16..29)?;
    let depth = ihdr[8];
    let valid_depth = match ihdr[9] {
        0 => matches!(depth, 1 | 2 | 4 | 8 | 16),
        2 | 4 | 6 => matches!(depth, 8 | 16),
        3 => matches!(depth, 1 | 2 | 4 | 8),
        _ => false,
    };
    if !valid_depth
        || ihdr[10..12] != [0, 0]
        || ihdr[12] > 1
        || crc32(bytes.get(12..29)?) != u32::from_be_bytes(array(bytes, 29)?)
    {
        return None;
    }
    let width = u32::from_be_bytes(array(ihdr, 0)?);
    let height = u32::from_be_bytes(array(ihdr, 4)?);
    let mut orientation = None;
    let mut offset = 33;
    loop {
        let size = u32::from_be_bytes(array(bytes, offset)?) as usize;
        let kind = bytes.get(offset + 4..offset + 8)?;
        let end = (offset + 8).checked_add(size)?.checked_add(4)?;
        if end as u64 > length || kind == b"IEND" {
            return None;
        }
        if kind == b"IDAT" {
            return Some((width, height, orientation.unwrap_or(1)));
        }
        if kind == b"eXIf" {
            let crc_offset = end - 4;
            if orientation.is_some()
                || crc32(bytes.get(offset + 4..crc_offset)?)
                    != u32::from_be_bytes(array(bytes, crc_offset)?)
            {
                return None;
            }
            orientation = Some(exif::orientation(bytes.get(offset + 8..crc_offset)?)?);
        }
        offset = end;
    }
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = u32::MAX;
    for &byte in bytes {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            crc = (crc >> 1) ^ (0xedb88320 & 0u32.wrapping_sub(crc & 1));
        }
    }
    !crc
}

fn gif(bytes: &[u8], length: u64) -> Option<Dimensions> {
    let width = u16::from_le_bytes(array(bytes, 6)?) as u32;
    let height = u16::from_le_bytes(array(bytes, 8)?) as u32;
    let mut offset = 13 + gif_table_bytes(*bytes.get(10)?);

    // A graphic-control or application extension can precede the first frame.
    while *bytes.get(offset)? == 0x21 {
        offset += 2;
        loop {
            let size = usize::from(*bytes.get(offset)?);
            offset += 1 + size;
            if size == 0 {
                break;
            }
        }
    }

    if *bytes.get(offset)? != 0x2c {
        return None;
    }
    let x = u16::from_le_bytes(array(bytes, offset + 1)?) as u32;
    let y = u16::from_le_bytes(array(bytes, offset + 3)?) as u32;
    let frame_width = u16::from_le_bytes(array(bytes, offset + 5)?) as u32;
    let frame_height = u16::from_le_bytes(array(bytes, offset + 7)?) as u32;
    let lzw_header = offset + 10 + gif_table_bytes(*bytes.get(offset + 9)?);
    if frame_width == 0
        || frame_height == 0
        || x + frame_width > width
        || y + frame_height > height
        || length <= lzw_header as u64
        || !(2..=8).contains(bytes.get(lzw_header)?)
    {
        return None;
    }
    Some((width, height, 1))
}

fn gif_table_bytes(packed: u8) -> usize {
    if packed & 0x80 == 0 {
        0
    } else {
        3 << ((packed & 7) + 1)
    }
}

fn array<const N: usize>(data: &[u8], start: usize) -> Option<[u8; N]> {
    data.get(start..start.checked_add(N)?)?.try_into().ok()
}

#[cfg(test)]
mod tests;
