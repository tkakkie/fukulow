#![cfg(test)]

use sqlx::{ConnectOptions, PgPool};
use std::{
    ffi::OsStr,
    os::unix::ffi::OsStrExt,
    process::{Command, Output},
};
use uuid::Uuid;

#[allow(dead_code, unused_imports)]
#[path = "support/pools.rs"]
mod test_support;

fn cmd() -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_fukulow-server"));
    command.env_clear().arg("search-terms");
    command
}

fn run(url: &str, action: &str, org: Uuid, code: i32) -> String {
    let output = cmd()
        .env("DATABASE_URL", url)
        .env("RUST_LOG", "debug")
        .args([action, &org.to_string()])
        .output()
        .unwrap();
    let text = output_text(&output);
    assert_eq!(output.status.code(), Some(code), "{text}");
    assert!(!text.contains("search-repair-private-body"));
    assert!(!text.contains("☠☃"));
    text
}

fn output_text(output: &Output) -> String {
    format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    )
}

#[test]
fn search_terms_cli_requires_exactly_one_organization_uuid() {
    let uuid = Uuid::new_v4().to_string();
    for args in [
        vec![],
        vec!["verify"],
        vec!["other", &uuid],
        vec!["repair", "--all"],
        vec!["verify", "invalid-org"],
        vec!["repair", &uuid, "unexpected"],
    ] {
        let output = cmd().args(args).output().unwrap();
        assert_eq!(output.status.code(), Some(2), "{}", output_text(&output));
        assert!(output.stdout.is_empty());
        assert_eq!(
            String::from_utf8_lossy(&output.stderr),
            "Usage: fukulow-server search-terms verify|repair <organization UUID>\n"
        );
    }
    let invalid = cmd()
        .arg("verify")
        .arg(OsStr::from_bytes(b"invalid-uuid-\xff"))
        .output()
        .unwrap();
    assert_eq!(invalid.status.code(), Some(2), "{}", output_text(&invalid));
    assert!(invalid.stdout.is_empty());
}

async fn seed_message(owner: &PgPool, body: &str) -> (Uuid, Uuid) {
    let org = Uuid::new_v4();
    let account = Uuid::new_v4();
    let member = Uuid::new_v4();
    let channel = Uuid::new_v4();
    let message = Uuid::new_v4();
    sqlx::query("INSERT INTO organizations (organization_id, name) VALUES ($1, 'Org')")
        .bind(org)
        .execute(owner)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO accounts (id,email,password_hash) VALUES ($1,'cli@example.com','unused')",
    )
    .bind(account)
    .execute(owner)
    .await
    .unwrap();
    sqlx::query("INSERT INTO users (organization_id,id,account_id,name,role) VALUES ($1,$2,$3,'Member','member')")
        .bind(org).bind(member).bind(account).execute(owner).await.unwrap();
    sqlx::query("INSERT INTO channels (organization_id,id,name,visibility) VALUES ($1,$2,'Channel','public')")
        .bind(org).bind(channel).execute(owner).await.unwrap();
    sqlx::query(
        "INSERT INTO messages (organization_id,id,channel_id,sender,client_message_id,body,seq)
        VALUES ($1,$2,$3,$4,gen_random_uuid(),$5,1)",
    )
    .bind(org)
    .bind(message)
    .bind(channel)
    .bind(member)
    .bind(body)
    .execute(owner)
    .await
    .unwrap();
    (org, message)
}

#[fukulow_test::test]
async fn search_terms_cli_reports_consistent_mismatch_and_error_without_payloads(pool: PgPool) {
    let pools = test_support::TestPools::new(pool).await;
    let url = pools.app.connect_options().to_url_lossy();
    let owner = &pools.admin;
    let (org, message) = seed_message(owner, "search-repair-private-body").await;
    sqlx::query("INSERT INTO message_search_terms (organization_id,channel_id,message_id,created_at,term)
        SELECT organization_id,channel_id,id,created_at,'☠☃' FROM messages WHERE organization_id=$1 AND id=$2")
        .bind(org).bind(message).execute(owner).await.unwrap();

    let mismatch = run(url.as_str(), "verify", org, 1);
    assert!(mismatch.contains("status=mismatch messages_scanned=1 extra=1"));
    assert!(run(url.as_str(), "verify", Uuid::new_v4(), 2).contains("reason=unknown_organization"));

    sqlx::raw_sql(
        "CREATE FUNCTION test_fail_insert() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'injected repair insert error'; END $$;
        CREATE TRIGGER test_fail_insert BEFORE INSERT ON message_search_terms
        FOR EACH ROW EXECUTE FUNCTION test_fail_insert();",
    )
    .execute(owner)
    .await
    .unwrap();
    let incomplete = run(url.as_str(), "repair", org, 2);
    assert!(incomplete.contains("pass=repair failure_total=1"));
    assert!(incomplete.contains(&format!("message={message} reason=database_error")));
    assert!(incomplete.contains("status=incomplete"));
    assert!(!incomplete.contains("injected repair insert error"));
    sqlx::raw_sql("DROP TRIGGER test_fail_insert ON message_search_terms")
        .execute(owner)
        .await
        .unwrap();

    let repaired = run(url.as_str(), "repair", org, 0);
    assert!(repaired.contains("batches_changed=1 removed=0"));
    assert!(repaired.contains("status=consistent messages_scanned=1"));
    assert!(run(url.as_str(), "verify", org, 0).contains("status=consistent"));
    assert!(run(url.as_str(), "repair", org, 0).contains("batches_changed=0 removed=0 inserted=0"));

    sqlx::query("INSERT INTO messages(organization_id,id,channel_id,sender,client_message_id,body,seq)
        SELECT organization_id,gen_random_uuid(),channel_id,sender,gen_random_uuid(),repeat('x',4001),n
        FROM messages CROSS JOIN generate_series(2,24) n WHERE organization_id=$1 AND id=$2")
        .bind(org).bind(message).execute(owner).await.unwrap();
    let incomplete = run(url.as_str(), "verify", org, 2);
    assert!(incomplete.contains("pass=verification failure_total=23"));
    assert_eq!(incomplete.matches("reason=invalid_body").count(), 20);
}

#[fukulow_test::test]
async fn search_terms_cli_reports_progress_when_final_verification_aborts(pool: PgPool) {
    let pools = test_support::TestPools::new(pool).await;
    let url = pools.app.connect_options().to_url_lossy();
    let owner = &pools.admin;
    let (org, message) = seed_message(owner, "ab").await;
    let invalid = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO messages (organization_id,id,channel_id,sender,client_message_id,body,seq)
         SELECT organization_id,$3,channel_id,sender,gen_random_uuid(),repeat('x',4001),2
         FROM messages WHERE organization_id=$1 AND id=$2",
    )
    .bind(org)
    .bind(message)
    .bind(invalid)
    .execute(owner)
    .await
    .unwrap();

    sqlx::query(
        "INSERT INTO message_search_terms (organization_id,channel_id,message_id,created_at,term)
         SELECT organization_id,channel_id,id,created_at,lpad(to_hex(n),3,'0')
         FROM messages CROSS JOIN generate_series(1,512) n
         WHERE organization_id=$1 AND id=$2",
    )
    .bind(org)
    .bind(invalid)
    .execute(owner)
    .await
    .unwrap();

    // The term appears only after repair commits. Its next read-only scan fails.
    sqlx::raw_sql(
        "CREATE FUNCTION test_fail_verification() RETURNS boolean LANGUAGE plpgsql AS $$
         BEGIN
           IF current_setting('transaction_read_only') = 'on' THEN
             RAISE EXCEPTION 'injected verification error';
           END IF;
           RETURN true;
         END $$;
         CREATE POLICY test_fail_verification ON message_search_terms AS RESTRICTIVE FOR SELECT
         USING (CASE WHEN term = 'ab' THEN test_fail_verification() ELSE true END);",
    )
    .execute(owner)
    .await
    .unwrap();

    let incomplete = run(url.as_str(), "repair", org, 2);
    assert!(incomplete.contains("batches_changed=1 removed=0 inserted=1 status=incomplete"));
    for pass in ["repair", "verification"] {
        assert!(incomplete.contains(&format!(
            "pass={pass} failure_total=1\nmessage={invalid} reason=invalid_body"
        )));
    }
    assert!(incomplete.contains("verification=incomplete messages_scanned=0"));
    assert!(incomplete.contains("status=incomplete reason=database_error"));
    assert!(!incomplete.contains("injected verification error"));
}
