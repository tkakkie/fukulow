use super::*;
use crate::attachments::sweep;
use axum::body::Bytes;
use futures_util::stream;
use sqlx::postgres::{PgPoolOptions, PgSslMode};
use std::{
    io,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

#[fukulow_test::test]
async fn lost_upload_finish_commit_reply_preserves_ready_row_and_blob(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    let options = f.pools.app.connect_options();
    let upstream = (options.get_host().to_owned(), options.get_port());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let finishing = Arc::new(AtomicBool::new(false));
    let arm = finishing.clone();
    let (dropped, mut lost_reply) = tokio::sync::oneshot::channel();
    let (connected, mut cleanup_connection) = tokio::sync::oneshot::channel();
    let relay = tokio::spawn(async move {
        {
            let (mut client, _) = listener.accept().await.unwrap();
            let mut server = TcpStream::connect((upstream.0.as_str(), upstream.1))
                .await
                .unwrap();
            let (mut client_read, mut client_write) = client.split();
            let (mut server_read, mut server_write) = server.split();
            let requests = tokio::io::copy(&mut client_read, &mut server_write);
            let responses = async {
                loop {
                    let tag = server_read.read_u8().await.unwrap();
                    let size = server_read.read_u32().await.unwrap();
                    let mut body = vec![0; (size - 4) as usize];
                    server_read.read_exact(&mut body).await.unwrap();
                    if finishing.load(Ordering::SeqCst) && tag == b'C' && body == b"COMMIT\0" {
                        dropped.send(()).unwrap();
                        return;
                    }
                    client_write.write_u8(tag).await.unwrap();
                    client_write.write_u32(size).await.unwrap();
                    client_write.write_all(&body).await.unwrap();
                }
            };
            tokio::select! {
                result = requests => panic!("upload connection closed before finish COMMIT: {result:?}"),
                () = responses => {},
            }
        }
        // StorageError cleanup reconnects after the unconfirmed finish.
        let (mut client, _) = listener.accept().await.unwrap();
        connected.send(()).unwrap();
        let mut server = TcpStream::connect((upstream.0.as_str(), upstream.1))
            .await
            .unwrap();
        tokio::io::copy_bidirectional(&mut client, &mut server)
            .await
            .unwrap();
    });
    let proxy = PgPoolOptions::new()
        .max_connections(1)
        .acquire_timeout(Duration::from_secs(5))
        .connect_with(
            options
                .as_ref()
                .clone()
                .host("127.0.0.1")
                .port(port)
                .ssl_mode(PgSslMode::Disable),
        )
        .await
        .unwrap();
    let mut state = AppState::with_test_pool(f.pools.app.clone());
    state.pool = proxy.clone();
    state.attachment_uploads = Some(f.uploads.clone());
    let app = crate::app(state, Default::default());
    let client = Uuid::new_v4();
    let stream = stream::once(async move {
        // Begin has committed by the first body poll. Drop only finish's reply.
        arm.store(true, Ordering::SeqCst);
        Ok::<_, io::Error>(Bytes::from_static(b"abc"))
    });
    let response = tokio::time::timeout(
        Duration::from_secs(10),
        app.oneshot(f.request(client, 3, Body::from_stream(stream))),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    lost_reply
        .try_recv()
        .expect("finish COMMIT reply was dropped");
    cleanup_connection
        .try_recv()
        .expect("StorageError cleanup reconnected");
    proxy.close().await;
    relay.abort();
    if let Err(error) = relay.await {
        assert!(error.is_cancelled(), "{error}");
    }

    let retry = f.call(f.request(client, 3, Body::empty())).await;
    assert_eq!(retry.status(), StatusCode::CREATED);
    let id = body(retry).await["id"].as_str().unwrap().parse().unwrap();
    assert_eq!(tokio::fs::read(f.object(id)).await.unwrap(), b"abc");
    assert_eq!(f.attachment_count().await, 1);
    assert_eq!(f.balance().await, (0, 3, 3));

    f.expire(id, 1).await;
    sweep::sweep(&f.uploads, &f.pools.app, &mut sweep::Cursor::default())
        .await
        .unwrap();
    assert_eq!(f.assert_abandoned(client, "expired").await, id);
    let hash: Vec<u8> =
        sqlx::query_scalar("SELECT sha256 FROM attachments WHERE organization_id=$1 AND id=$2")
            .bind(f.org)
            .bind(id)
            .fetch_one(&f.pools.admin)
            .await
            .unwrap();
    use sha2::Digest;
    assert_eq!(hash, sha2::Sha256::digest(b"abc").as_slice());
    assert_eq!(f.balance().await, (0, 0, 0));
}
