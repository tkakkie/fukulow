mod bot;
mod http;
mod socket;
mod workload;

use std::{collections::BTreeSet, env, fs, path::Path, time::Duration};

use futures_util::{StreamExt, stream};
use hyper::Uri;
use serde::Deserialize;
use uuid::Uuid;
use workload::{Fixture, replay};

#[cfg(test)]
mod tests;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const USAGE: &str = "Usage: fukulow-load-bot replay <http-origin> <fixture.json> <concurrency>";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Identity {
    member: Uuid,
    token: String,
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    if args.as_slice() == ["--help"] {
        println!("{USAGE}");
        return Ok(());
    }
    let [command, origin, fixture, concurrency] = args.as_slice() else {
        return Err(USAGE.into());
    };
    if command != "replay" {
        return Err(USAGE.into());
    }
    require_launcher()?;
    let origin: Uri = origin.parse().map_err(|_| "invalid HTTP origin")?;
    if origin.scheme_str() != Some("http")
        || origin
            .authority()
            .is_none_or(|authority| authority.as_str().contains('@'))
        || origin.path() != "/"
        || origin.query().is_some()
    {
        return Err("use an http://host[:port] origin on the isolated measurement network".into());
    }
    let concurrency: usize = concurrency.parse()?;
    let cases: Vec<Fixture> =
        serde_json::from_slice(&fs::read(fixture)?).map_err(|_| "invalid replay fixture JSON")?;
    if concurrency == 0 || cases.is_empty() {
        return Err("concurrency and fixture count must be positive".into());
    }
    let mut channels = BTreeSet::new();
    for case in &cases {
        if !channels.insert((case.organization, case.channel))
            || case.reader.member == case.writer.member
        {
            return Err(
                "each case requires its own Channel and distinct reader and writer Members".into(),
            );
        }
        // Validate every token before starting any case.
        http::Http::new(&origin, case.organization, &case.reader)?;
        http::Http::new(&origin, case.organization, &case.writer)?;
    }

    let mut cases = stream::iter(cases.into_iter().enumerate().map(|(index, case)| {
        let origin = &origin;
        async move { (index + 1, replay(origin, case).await) }
    }))
    .buffer_unordered(concurrency);
    let mut completed = 0;
    let mut failed = 0;
    while let Some((case, result)) = cases.next().await {
        let row = match result {
            Ok(report) => {
                completed += 1;
                serde_json::json!({"case": case, "replay": report})
            }
            Err(error) => {
                failed += 1;
                serde_json::json!({"case": case, "error": error.to_string()})
            }
        };
        println!("BOT_REPLAY_CASE {row}");
    }
    println!(
        "BOT_REPLAY {}",
        serde_json::json!({"status": "REPORT ONLY", "completed": completed, "failed": failed})
    );
    Ok(())
}

fn require_launcher() -> Result<()> {
    if !cfg!(target_os = "linux") {
        return Err("run this workload on the approved Ubuntu host".into());
    }
    let marker = env::var_os("FUKULOW_HOST_BUSY").ok_or("missing launcher HOST-BUSY marker")?;
    let job = env::var("FUKULOW_LAUNCH_JOB")?;
    let session = env::var("FUKULOW_LAUNCH_SESSION")?;
    let marker = Path::new(&marker);
    if !marker.is_absolute() || !matches_claim(&fs::read_to_string(marker)?, &job, &session) {
        return Err("workload requires an approved launcher job holding HOST-BUSY".into());
    }
    Ok(())
}

fn matches_claim(claim: &str, job: &str, session: &str) -> bool {
    // The launcher writes "<queue>: <jobs> <UTC timestamp> session <id>".
    if job.is_empty() || session.is_empty() {
        return false;
    }
    let Some((prefix, active_session)) = claim
        .strip_suffix('\n')
        .and_then(|line| line.rsplit_once(" session "))
    else {
        return false;
    };
    let jobs = prefix
        .rsplit_once(": ")
        .and_then(|(_, tail)| tail.rsplit_once(' '))
        .map(|(jobs, _)| jobs);
    active_session == session
        && jobs.is_some_and(|jobs| jobs.split(", ").any(|active_job| active_job == job))
}
