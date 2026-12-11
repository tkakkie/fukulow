use super::*;
use sha2::{Digest, Sha256};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

#[fukulow_test::test]
async fn download_headers_use_detected_type_for_get_and_cookie_head(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    let mut png = vec![
        137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6,
        0, 0, 0, 31, 21, 196, 137,
    ];
    png.extend(b"\0\0\0\x01IDAT\0\0\0\0\0");
    for (seq, data, media, disposition) in [
        (
            1,
            b"<svg onload=\"alert(1)\">".to_vec(),
            "application/octet-stream",
            "attachment",
        ),
        (2, png, "image/png", "inline"),
        (3, vec![], "application/octet-stream", "attachment"),
    ] {
        let (id, _) = f.bound(f.channel, data.clone(), seq).await;
        let get = f.get(id, &f.token, &[]).await;
        let cookie = format!("__Host-fukulow_session={}", f.token);
        let head = f
            .call(download_request(
                Method::HEAD,
                f.org,
                id,
                "",
                &[(header::COOKIE, &cookie), (header::RANGE, "bytes=10000-")],
            ))
            .await;
        for response in [&get, &head] {
            assert_eq!(response.status(), StatusCode::OK);
            let headers = response.headers();
            assert_eq!(headers[header::CONTENT_TYPE], media);
            assert_eq!(headers[header::CONTENT_LENGTH], data.len().to_string());
            assert_eq!(headers[header::CACHE_CONTROL], "private, no-store");
            assert_eq!(
                headers[header::CONTENT_SECURITY_POLICY],
                "sandbox; default-src 'none'; frame-ancestors 'none'"
            );
            assert_eq!(headers[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
            assert_eq!(headers["cross-origin-resource-policy"], "same-origin");
            assert_eq!(headers[header::ACCEPT_RANGES], "bytes");
            assert_eq!(
                headers[header::ETAG],
                format!(
                    "\"{}\"",
                    Sha256::digest(&data)
                        .iter()
                        .map(|byte| format!("{byte:02x}"))
                        .collect::<String>()
                )
            );
            assert_eq!(
                headers[header::CONTENT_DISPOSITION],
                format!(
                    "{disposition}; filename=\"attachment\"; filename*=UTF-8''%E6%B7%BB%E4%BB%98.txt"
                )
            );
            assert!(!headers.contains_key(header::CONTENT_RANGE));
        }
        assert_eq!(
            to_bytes(get.into_body(), 1024).await.unwrap().as_ref(),
            data
        );
        assert!(to_bytes(head.into_body(), 1024).await.unwrap().is_empty());
    }
}

#[fukulow_test::test]
async fn download_supports_single_ranges_and_strong_if_range(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    let (id, _) = f.bound(f.channel, b"0123456789".to_vec(), 1).await;
    let response = f.get(id, &f.token, &[]).await;
    let etag = response.headers()[header::ETAG]
        .to_str()
        .unwrap()
        .to_owned();
    drop(response);
    let weak = format!("W/{etag}");
    for (range, guard, expected_bytes, content_range) in [
        (
            "bytes=2-4",
            Some(etag.as_str()),
            "234",
            Some("bytes 2-4/10"),
        ),
        ("bytes=8-", None, "89", Some("bytes 8-9/10")),
        ("bytes=-3", None, "789", Some("bytes 7-9/10")),
        (
            "bytes=8-184467440737095516160",
            None,
            "89",
            Some("bytes 8-9/10"),
        ),
        (
            "bytes=-184467440737095516160",
            None,
            "0123456789",
            Some("bytes 0-9/10"),
        ),
        ("bytes=0-2,6-7", None, "0123456789", None),
        ("pages=0-1", None, "0123456789", None),
        ("bytes=2-1", None, "0123456789", None),
        ("bytes=xxx", None, "0123456789", None),
        ("bytes=99-", Some("\"stale\""), "0123456789", None),
        ("bytes=0-1", Some(weak.as_str()), "0123456789", None),
        (
            "bytes=0-1",
            Some("Thu, 01 Jan 1970 00:00:00 GMT"),
            "0123456789",
            None,
        ),
    ] {
        let mut headers = vec![(header::RANGE, range)];
        if let Some(guard) = guard {
            headers.push((header::IF_RANGE, guard));
        }
        let response = f.get(id, &f.token, &headers).await;
        assert_eq!(
            response.status(),
            if content_range.is_some() {
                StatusCode::PARTIAL_CONTENT
            } else {
                StatusCode::OK
            },
            "{headers:?}"
        );
        assert_eq!(
            response
                .headers()
                .get(header::CONTENT_RANGE)
                .map(|value| value.to_str().unwrap()),
            content_range
        );
        assert_eq!(response.headers()[header::ETAG], etag);
        assert_eq!(
            response.headers()[header::CONTENT_LENGTH],
            expected_bytes.len().to_string()
        );
        assert_eq!(
            to_bytes(response.into_body(), 1024).await.unwrap(),
            expected_bytes
        );
    }
    let repeated = f
        .get(
            id,
            &f.token,
            &[(header::RANGE, "bytes=0-2"), (header::RANGE, "bytes=6-7")],
        )
        .await;
    assert_eq!(repeated.status(), StatusCode::OK);
    for range in ["bytes=10-", "bytes=184467440737095516160-", "bytes=-0"] {
        let response = f.get(id, &f.token, &[(header::RANGE, range)]).await;
        assert_eq!(response.headers()[header::CONTENT_RANGE], "bytes */10");
        denial(
            response,
            StatusCode::RANGE_NOT_SATISFIABLE,
            "attachment_range_unsatisfiable",
        )
        .await;
    }
    let (empty, _) = f.bound(f.channel, vec![], 2).await;
    let response = f.get(empty, &f.token, &[(header::RANGE, "bytes=0-")]).await;
    assert_eq!(response.headers()[header::CONTENT_RANGE], "bytes */0");
    denial(
        response,
        StatusCode::RANGE_NOT_SATISFIABLE,
        "attachment_range_unsatisfiable",
    )
    .await;
}

#[fukulow_test::test]
async fn matching_validator_skips_blob_access_for_get_and_head(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    let (id, _) = f.bound(f.channel, b"bytes".to_vec(), 1).await;
    let response = f.get(id, &f.token, &[]).await;
    let etag = response.headers()[header::ETAG]
        .to_str()
        .unwrap()
        .to_owned();
    drop(response);
    std::fs::remove_file(f.object(id)).unwrap();
    let weak = format!("\"different,tag\", W/{etag}");
    for validator in [etag.as_str(), weak.as_str(), "*"] {
        for method in [Method::GET, Method::HEAD] {
            let response = f
                .call(download_request(
                    method,
                    f.org,
                    id,
                    &f.token,
                    &[
                        (header::IF_NONE_MATCH, validator),
                        (header::RANGE, "bytes=9000-"),
                    ],
                ))
                .await;
            assert_eq!(response.status(), StatusCode::NOT_MODIFIED);
            assert_eq!(response.headers()[header::ETAG], etag);
            assert_eq!(
                response.headers()[header::CACHE_CONTROL],
                "private, no-store"
            );
            assert!(!response.headers().contains_key(header::CONTENT_RANGE));
            assert!(
                to_bytes(response.into_body(), 1024)
                    .await
                    .unwrap()
                    .is_empty()
            );
        }
    }
    let response = f
        .get(id, &f.token, &[(header::IF_NONE_MATCH, "\"other\"")])
        .await;
    denial(
        response,
        StatusCode::SERVICE_UNAVAILABLE,
        "attachment_storage_unavailable",
    )
    .await;
}

#[fukulow_test::test]
async fn get_and_head_304_omit_content_length_on_the_wire(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    let (id, _) = f.bound(f.channel, b"bytes".to_vec(), 1).await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, f.app).await.unwrap() });
    for method in [Method::GET, Method::HEAD] {
        let mut stream = TcpStream::connect(address).await.unwrap();
        stream.write_all(format!(
            "{method} /api/v1/orgs/{}/attachments/{id} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {}\r\nIf-None-Match: *\r\nConnection: close\r\n\r\n",
            f.org, f.token,
        ).as_bytes()).await.unwrap();
        let mut response = String::new();
        tokio::time::timeout(Duration::from_secs(5), stream.read_to_string(&mut response))
            .await
            .unwrap()
            .unwrap();
        let (headers, body) = response.split_once("\r\n\r\n").unwrap();
        let headers = headers.to_ascii_lowercase();
        assert!(headers.starts_with("http/1.1 304 "), "{method}: {response}");
        assert!(
            !headers.contains("\r\ncontent-length:"),
            "{method}: {response}"
        );
        assert!(
            !headers.contains("\r\ntransfer-encoding:"),
            "{method}: {response}"
        );
        assert!(headers.contains("\r\ncache-control: private, no-store"));
        assert!(headers.contains("\r\netag:"));
        assert!(body.is_empty());
    }
    server.abort();
}
