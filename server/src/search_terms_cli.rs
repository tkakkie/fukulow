use std::ffi::OsString;

use fukulow_server::messages::search_terms::{
    self, Changes, Failure, Failures, RepairOutcome, Report, VerifyError,
};
use sqlx::{ConnectOptions, postgres::PgPoolOptions};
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

pub(super) async fn execute(args: &[OsString]) -> i32 {
    let Some((action, org)) = parse(args) else {
        eprintln!("{USAGE}");
        return 2;
    };
    let options = match super::database_url()
        .and_then(|url| super::database_options(super::DATABASE_URL, &url))
    {
        Ok(options) => options,
        Err(error) => {
            eprintln!("organization={org} status=error reason=database_url {error}");
            return 2;
        }
    };
    let options = options
        .options([
            ("statement_timeout", "5s"),
            ("lock_timeout", "1s"),
            ("transaction_timeout", "0"),
            ("idle_in_transaction_session_timeout", "0"),
            ("client_min_messages", "error"),
        ])
        .disable_statement_logging();
    let Ok(pool) = PgPoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await
    else {
        eprintln!(
            "organization={org} status=error reason=database_connection; check DATABASE_URL credentials and PostgreSQL availability"
        );
        return 2;
    };
    let code = match action {
        Action::Verify => match search_terms::verify(&pool, org).await {
            Ok(report) => report_result(org, &report),
            Err(error) => verification_error(org, "status", &error),
        },
        Action::Repair => match search_terms::repair(&pool, org).await {
            Ok(RepairOutcome::Verified {
                changes,
                failures,
                report,
            }) => {
                print_changes(org, &changes, false);
                print_failures(org, "repair", &failures);
                if failures.total != 0 {
                    print_verification(org, &report, "verification", false);
                    eprintln!("organization={org} status=incomplete");
                    2
                } else {
                    report_result(org, &report)
                }
            }
            Ok(RepairOutcome::Aborted {
                changes,
                failures,
                verification,
                reason,
            }) => {
                print_changes(org, &changes, true);
                print_failures(org, "repair", &failures);
                if let Some(report) = verification {
                    print_verification(org, &report, "verification", true);
                }
                print_failure(org, &reason, "incomplete")
            }
            Ok(RepairOutcome::CommitUnconfirmed {
                changes,
                failures,
                verification,
            }) => {
                print_changes(org, &changes, true);
                print_failures(org, "repair", &failures);
                match verification {
                    Ok(report) => print_verification(org, &report, "verification", false),
                    Err(error) => {
                        verification_error(org, "verification", &error);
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
    print_verification(org, report, "status", false);
    if report.failures.total != 0 {
        2
    } else {
        i32::from(!report.consistent())
    }
}

fn print_changes(org: Uuid, changes: &Changes, incomplete: bool) {
    let status = if incomplete { " status=incomplete" } else { "" };
    println!(
        "organization={org} batches_changed={} removed={} inserted={}{status}",
        changes.batches, changes.removed, changes.inserted
    );
}

fn print_verification(org: Uuid, report: &Report, field: &str, aborted: bool) {
    let status = if aborted || report.failures.total != 0 {
        "incomplete"
    } else if report.consistent() {
        "consistent"
    } else {
        "mismatch"
    };
    println!(
        "organization={org} {field}={status} messages_scanned={} extra={} wrong_created_at={} missing={} left_after_delete={}",
        report.messages_scanned,
        report.extra,
        report.wrong_created_at,
        report.missing,
        report.left_after_delete
    );
    print_failures(org, "verification", &report.failures);
}

fn print_failures(org: Uuid, pass: &str, failures: &Failures) {
    if failures.total != 0 {
        eprintln!(
            "organization={org} pass={pass} failure_total={}",
            failures.total
        );
        for (id, error) in &failures.samples {
            eprintln!("message={id} reason={}", reason(error));
        }
    }
}

fn reason(error: &Failure) -> &'static str {
    match error {
        Failure::IncompatibleDatabase => "incompatible_search_database",
        Failure::UnknownOrganization => "unknown_organization",
        Failure::InconsistentStorage => "inconsistent_storage",
        Failure::InvalidBody => "invalid_body",
        Failure::Database => "database_error",
        Failure::Connection => "database_connection",
        Failure::Timeout => "database_timeout_or_contention",
        Failure::CommitUnconfirmed | Failure::UnconfirmedConnection => "commit_unconfirmed",
        Failure::BodyKeepsChanging => "body_keeps_changing",
    }
}

fn failure(org: Uuid, error: &Failure) -> i32 {
    let status = match error {
        Failure::IncompatibleDatabase | Failure::UnknownOrganization => "error",
        _ => "incomplete",
    };
    print_failure(org, error, status)
}

fn verification_error(org: Uuid, field: &str, error: &VerifyError) -> i32 {
    if let Some(report) = &error.partial {
        print_verification(org, report, field, true);
        print_failure(org, &error.reason, "incomplete")
    } else {
        failure(org, &error.reason)
    }
}

fn print_failure(org: Uuid, error: &Failure, status: &str) -> i32 {
    eprintln!(
        "organization={org} status={status} reason={}",
        reason(error)
    );
    2
}
