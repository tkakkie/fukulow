use axum::http::{HeaderMap, HeaderValue, header};

pub(super) fn not_modified(headers: &HeaderMap, etag: &HeaderValue) -> bool {
    headers.get_all(header::IF_NONE_MATCH).iter().any(|value| {
        let value = value.as_bytes().trim_ascii();
        if value == b"*" {
            return true;
        }
        let mut quoted = false;
        value
            .split(|&byte| {
                if byte == b'"' {
                    quoted = !quoted;
                }
                byte == b',' && !quoted
            })
            .any(|tag| {
                let tag = tag.trim_ascii();
                tag.strip_prefix(b"W/").unwrap_or(tag) == etag.as_bytes()
            })
    })
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Selection {
    Full,
    Partial { start: u64, end: u64 },
    Unsatisfiable,
}

pub(super) fn select(headers: &HeaderMap, etag: &HeaderValue, length: u64) -> Selection {
    let mut guards = headers.get_all(header::IF_RANGE).iter();
    if let Some(guard) = guards.next()
        && (guard.as_bytes().trim_ascii() != etag.as_bytes() || guards.next().is_some())
    {
        return Selection::Full;
    }

    let mut ranges = headers.get_all(header::RANGE).iter();
    let Some(range) = ranges.next() else {
        return Selection::Full;
    };
    if ranges.next().is_some() {
        return Selection::Full;
    }
    let Ok(value) = range.to_str() else {
        return Selection::Full;
    };
    let Some((unit, bytes)) = value.trim().split_once('=') else {
        return Selection::Full;
    };
    if !unit.eq_ignore_ascii_case("bytes") || bytes.contains(',') {
        return Selection::Full;
    }
    let Some((first, last)) = bytes.trim().split_once('-') else {
        return Selection::Full;
    };
    if first.is_empty() {
        return match decimal(last) {
            Some(suffix) if length > 0 && suffix > 0 => Selection::Partial {
                start: length.saturating_sub(suffix),
                end: length - 1,
            },
            Some(_) => Selection::Unsatisfiable,
            None => Selection::Full,
        };
    }
    let Some(start) = decimal(first) else {
        return Selection::Full;
    };
    let end = if last.is_empty() {
        u64::MAX
    } else {
        match decimal(last) {
            Some(end) if end >= start => end,
            _ => return Selection::Full,
        }
    };
    if start >= length {
        return Selection::Unsatisfiable;
    }
    Selection::Partial {
        start,
        end: end.min(length - 1),
    }
}

fn decimal(value: &str) -> Option<u64> {
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    Some(value.bytes().fold(0u64, |value, byte| {
        value
            .saturating_mul(10)
            .saturating_add(u64::from(byte - b'0'))
    }))
}
