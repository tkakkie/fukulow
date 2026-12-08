use std::ffi::OsString;

use fukulow_server::messages::search_terms::{self, Failure, RepairOutcome, Report};
use sqlx::{
    ConnectOptions,
    postgres::{PgConnectOptions, PgPoolOptions},
};
use uuid::Uuid;

const USAGE: &str = "Usage: fukulow-server search-terms verify|repair <organization UUID>";

enum Action {
    Verify,
    Repair,
}

fn parse(args: &[OsString]) -> Option<(Action, Uuid)> {
    let [action, target] = args else {
        return None;
    };
    let action = match action.to_str()? {
        "verify" => Action::Verify,
        "repair" => Action::Repair,
        _ => return None,
    };
    Some((action, Uuid::parse_str(target.to_str()?).ok()?))
}

#[tokio::main]
pub(super) async fn execute(args: &[OsString]) -> i32 {
    let Some((action, org)) = parse(args) else {
        eprintln!("{USAGE}");
        return 2;
    };
    let Ok(url) = super::database_url() else {
        eprintln!("organization={org} status=error reason=database_url");
        return 2;
    };
    let Ok(options) = url.parse::<PgConnectOptions>() else {
        eprintln!("organization={org} status=error reason=database_url");
        return 2;
    };
    let options = options
        .options([
            ("statement_timeout", "5s"),
            ("lock_timeout", "1s"),
            ("client_min_messages", "error"),
        ])
        .disable_statement_logging();
    let Ok(pool) = PgPoolOptions::new()
        .max_connections(2)
        .connect_with(options)
        .await
    else {
        eprintln!("organization={org} status=error reason=database_connection");
        return 2;
    };
    let code = match action {
        Action::Verify => match search_terms::verify(&pool, org).await {
            Ok(report) => report_result(org, &report),
            Err(error) => failure(org, &error),
        },
        Action::Repair => match search_terms::repair(&pool, org).await {
            Ok(RepairOutcome::Verified { changes, report }) => {
                println!(
                    "organization={org} messages_changed={} removed={} inserted={}",
                    changes.messages, changes.removed, changes.inserted
                );
                report_result(org, &report)
            }
            Ok(RepairOutcome::CommitUnconfirmed { verification }) => {
                match verification {
                    Ok(report) => {
                        print_report(org, &report, "verification");
                    }
                    Err(error) => {
                        failure(org, &error);
                    }
                }
                failure(org, &Failure::CommitUnconfirmed)
            }
            Err(error) => failure(org, &error),
        },
    };
    pool.close().await;
    code
}

fn report_result(org: Uuid, report: &Report) -> i32 {
    print_report(org, report, "status");
    i32::from(!report.consistent())
}

fn print_report(org: Uuid, report: &Report, field: &str) {
    let status = if report.consistent() {
        "consistent"
    } else {
        "mismatch"
    };
    println!(
        "organization={org} {field}={status} messages_scanned={} messages_affected={} extra={} wrong_created_at={} missing={} left_after_delete={}",
        report.messages_scanned,
        report.messages_affected,
        report.extra,
        report.wrong_created_at,
        report.missing,
        report.left_after_delete
    );
}

fn failure(org: Uuid, error: &Failure) -> i32 {
    let (status, reason) = match error {
        Failure::IncompatibleDatabase => ("error", "incompatible_search_database"),
        Failure::UnknownOrganization => ("error", "unknown_organization"),
        Failure::InconsistentStorage => ("incomplete", "inconsistent_storage"),
        Failure::Database => ("incomplete", "database_error"),
        Failure::Timeout => ("incomplete", "database_timeout_or_contention"),
        Failure::CommitUnconfirmed => ("incomplete", "commit_unconfirmed"),
    };
    eprintln!("organization={org} status={status} reason={reason}");
    2
}
