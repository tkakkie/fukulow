use super::*;

fn png_header(width: u32, height: u32) -> Vec<u8> {
    let mut png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR".to_vec();
    png.extend(width.to_be_bytes());
    png.extend(height.to_be_bytes());
    png.extend([8, 6, 0, 0, 0]);
    png.extend(crc32(&png[12..]).to_be_bytes());
    png.extend(b"\0\0\0\x01IDAT");
    png.extend([0; 5]);
    png
}

fn jpeg_header() -> Vec<u8> {
    let mut jpeg = b"\xff\xd8\xff\xe1\0\x22Exif\0\0".to_vec();
    jpeg.extend(b"II*\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0\x06\0\0\0\0\0\0\0");
    jpeg.extend(b"\xff\xc0\0\x0b\x08\0\x02\0\x03\x01\x01\x11\0");
    jpeg.extend(b"\xff\xda\0\x08\x01\x01\0\0\x3f\0");
    jpeg.extend(b"\x00\xff\xd9");
    jpeg
}

const GIF: &[u8] = b"GIF89a\x01\0\x02\0\0\0\0\x2c\0\0\0\0\x01\0\x02\0\0\x02";
const WEBP: &[u8] = b"RIFF\x12\0\0\0WEBPVP8L\x06\0\0\0\x2f\x01\0\0\0\0";

#[test]
fn image_headers_use_magic_and_exif_without_decoding_payload() {
    for (data, expected) in [
        (
            png_header(7, 5),
            Image {
                media_type: "image/png",
                width: 7,
                height: 5,
            },
        ),
        (
            jpeg_header(),
            Image {
                media_type: "image/jpeg",
                width: 2,
                height: 3,
            },
        ),
        (
            GIF.to_vec(),
            Image {
                media_type: "image/gif",
                width: 1,
                height: 2,
            },
        ),
        (
            WEBP.to_vec(),
            Image {
                media_type: "image/webp",
                width: 2,
                height: 1,
            },
        ),
    ] {
        assert_eq!(detect(&data, data.len() as u64), Some(expected));
        assert_eq!(detect(&data[..8], data.len() as u64), None);
    }
}

#[test]
fn corrupt_and_out_of_bounds_headers_fall_back_to_octet_stream() {
    for (width, height, valid) in [
        (0, 1, false),
        (16_384, 1, true),
        (16_385, 1, false),
        (8_000, 5_000, true),
        (8_001, 5_000, false),
        (u32::MAX, u32::MAX, false),
    ] {
        let png = png_header(width, height);
        assert_eq!(detect(&png, png.len() as u64).is_some(), valid);
    }
    let mut png = png_header(10, 12);
    png[29] ^= 1;
    let mut jpeg = jpeg_header();
    jpeg[13] ^= 1;
    let mut webp = WEBP.to_vec();
    webp[4] += 1;
    let mut gif = GIF.to_vec();
    gif[18] = 255;
    for corrupt in [
        png,
        jpeg,
        GIF[..13].to_vec(),
        gif,
        webp,
        b"<svg onload='foo'>".to_vec(),
    ] {
        assert_eq!(detect(&corrupt, corrupt.len() as u64), None);
    }
}
