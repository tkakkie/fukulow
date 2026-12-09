mod bot;
mod http;
mod notify;
mod socket;

use hyper::Uri;
use serde::Deserialize;
use std::{env, fs, path::Path, time::Duration};
use uuid::Uuid;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Identity {
    member: Uuid,
    token: String,
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let [origin, fixture] = args.as_slice() else {
        return Err("expected loopback HTTP origin and per-lane fixture".into());
    };
    let origin: Uri = origin.parse()?;
    if !cfg!(target_os = "linux")
        || origin.scheme_str() != Some("http")
        || origin.host() != Some("127.0.0.1")
    {
        return Err("expected an isolated loopback HTTP origin on Ubuntu".into());
    }
    let marker = env::var("FUKULOW_HOST_BUSY")?;
    let job = env::var("FUKULOW_LAUNCH_JOB")?;
    let session = env::var("FUKULOW_LAUNCH_SESSION")?;
    if !Path::new(&marker).is_absolute()
        || !fs::read_to_string(marker)?
            .strip_suffix('\n')
            .and_then(|line| line.rsplit_once(" session "))
            .is_some_and(|(head, owner)| {
                owner == session
                    && head.rsplit_once(": ").is_some_and(|(_, args)| {
                        args.rsplit_once(' ').is_some_and(|(jobs, _)| jobs == job)
                    })
            })
    {
        return Err("writer requires the active #413 launcher claim".into());
    }
    let fixture =
        serde_json::from_slice(&fs::read(fixture)?).map_err(|_| "invalid writer fixture")?;
    notify::run(&origin, fixture).await
}
