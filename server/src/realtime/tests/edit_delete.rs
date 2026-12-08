use super::*;

#[fukulow_test::test]
async fn edit_and_delete_gap_fill_and_replay_respect_private_and_foreign_channel_denials(
    pool: PgPool,
) {
    let f = fixture(&pool).await;
    let private = channel(&pool, f.organization, f.member, true).await;
    let (_, nonmember) = member(&pool, f.organization).await;
    let other_org = organization(&pool).await;
    let (_, outsider) = member(&pool, other_org).await;
    let mut allowed = f.server.connect(&f.token).await;
    subscribe(&mut allowed, private, 0).await;
    ready(&mut allowed, private, 0).await;
    let mut denied_sockets = Vec::new();
    for token in [&nonmember, &outsider] {
        let mut socket = f.server.connect(token).await;
        subscribe(&mut socket, private, 0).await;
        denied(&mut socket, private).await;
        denied_sockets.push(socket);
    }
    let first = post(&f, private).await;
    assert_eq!(event(&mut allowed).await["message"], first);

    let id: Uuid = serde_json::from_value(first["id"].clone()).unwrap();
    let mut tx = pool.begin().await.unwrap();
    sqlx::query(
        "INSERT INTO channel_log (organization_id,channel_id,event_seq,kind,message_id,sender,operation_id)
         VALUES ($1,$2,2,'edit',$3,$4,gen_random_uuid()), ($1,$2,3,'delete',$3,$4,gen_random_uuid())",
    ).bind(f.organization).bind(private).bind(id).bind(f.member).execute(&mut *tx).await.unwrap();
    sqlx::query("UPDATE messages SET deleted=true,version=3 WHERE organization_id=$1 AND id=$2")
        .bind(f.organization)
        .bind(id)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("UPDATE channel_message_sequences SET seq=3,mutation_seq=3 WHERE organization_id=$1 AND channel_id=$2")
        .bind(f.organization).bind(private).execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();

    // The next send exposes a gap in the process-local publication cursor.
    let next = post(&f, private).await;
    let edit = event(&mut allowed).await;
    let delete = event(&mut allowed).await;
    assert_eq!(
        (edit["seq"].as_i64(), edit["kind"].as_str()),
        (Some(2), Some("edit"))
    );
    assert_eq!(
        (delete["seq"].as_i64(), delete["kind"].as_str()),
        (Some(3), Some("delete"))
    );
    assert_eq!(edit["message"], delete["message"]);
    assert_eq!(delete["message"]["id"], json!(id));
    assert_eq!(delete["message"]["deleted"], true);
    for field in ["body", "mentions", "edited_at"] {
        assert!(delete["message"].get(field).is_none());
    }
    assert_eq!(event(&mut allowed).await["message"], next);
    f.state.message_delivery.flush().await;
    for socket in &mut denied_sockets {
        silent(socket).await;
        subscribe(socket, private, 1).await;
        denied(socket, private).await;
    }
    let mut replay = f.server.connect(&f.token).await;
    subscribe(&mut replay, private, 1).await;
    assert_eq!(event(&mut replay).await, edit);
    assert_eq!(event(&mut replay).await, delete);
    assert_eq!(event(&mut replay).await["message"], next);
    ready(&mut replay, private, 4).await;
}
