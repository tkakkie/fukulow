use crate::optional_env;
use fukulow_server::{
    attachments::{DownloadLimits, UploadLimits, Uploads},
    blobs::fs::FsBlobStore,
};
use std::{io::ErrorKind, path::PathBuf};

pub async fn open() -> Result<Option<Uploads>, String> {
    match optional_env("FUKULOW_ATTACHMENTS")?.as_deref() {
        None | Some("disabled") => Ok(None),
        Some("fs") => {
            let directory = std::env::var_os("FUKULOW_ATTACHMENTS_DIR")
                .filter(|path| !path.is_empty())
                .ok_or("FUKULOW_ATTACHMENTS_DIR must name an existing private directory")?;
            let limits = limits()?;
            let downloads = download_limits()?;
            FsBlobStore::new(PathBuf::from(directory))
                .await
                .map(|store| Some(Uploads::new(store, limits).with_download_limits(downloads)))
                .map_err(|error| {
                    if error.kind() == ErrorKind::PermissionDenied {
                        return format!("FUKULOW_ATTACHMENTS_DIR is unusable. {error}");
                    }
                    "FUKULOW_ATTACHMENTS_DIR must name an existing private directory".into()
                })
        }
        Some(_) => Err("FUKULOW_ATTACHMENTS must be disabled or fs".into()),
    }
}

fn limits() -> Result<UploadLimits, String> {
    let defaults = UploadLimits::default();
    Ok(UploadLimits {
        file_bytes: cap(
            "FUKULOW_ATTACHMENT_FILE_BYTES",
            defaults.file_bytes,
            90 * 1024 * 1024,
        )?,
        organization_bytes: cap(
            "FUKULOW_ATTACHMENT_ORGANIZATION_BYTES",
            defaults.organization_bytes,
            1024_i64.pow(4),
        )?,
        storage_bytes: cap(
            "FUKULOW_ATTACHMENT_STORAGE_BYTES",
            defaults.storage_bytes,
            1024_i64.pow(4),
        )?,
        member_unbound: cap(
            "FUKULOW_ATTACHMENT_MEMBER_UNBOUND",
            defaults.member_unbound,
            1000,
        )?,
        member_concurrent: cap(
            "FUKULOW_ATTACHMENT_MEMBER_CONCURRENT",
            defaults.member_concurrent,
            32,
        )?,
        process_concurrent: cap(
            "FUKULOW_ATTACHMENT_PROCESS_CONCURRENT",
            defaults.process_concurrent,
            64,
        )?,
        member_per_minute: cap(
            "FUKULOW_ATTACHMENT_MEMBER_PER_MINUTE",
            defaults.member_per_minute,
            1000,
        )?,
        process_per_minute: cap(
            "FUKULOW_ATTACHMENT_PROCESS_PER_MINUTE",
            defaults.process_per_minute,
            4000,
        )?,
    })
}

fn download_limits() -> Result<DownloadLimits, String> {
    let defaults = DownloadLimits::default();
    Ok(DownloadLimits {
        member_concurrent: cap(
            "FUKULOW_DOWNLOAD_MEMBER_CONCURRENT",
            defaults.member_concurrent,
            32,
        )?,
        process_concurrent: cap(
            "FUKULOW_DOWNLOAD_PROCESS_CONCURRENT",
            defaults.process_concurrent,
            128,
        )?,
        deadline_seconds: cap(
            "FUKULOW_DOWNLOAD_DEADLINE_SECONDS",
            defaults.deadline_seconds,
            300,
        )?,
        class_b_monthly: cap(
            "FUKULOW_DOWNLOAD_CLASS_B_MONTHLY",
            defaults.class_b_monthly,
            3_000_000,
        )?,
    })
}

fn cap<T: Copy + Ord + From<u8> + std::str::FromStr + std::fmt::Display>(
    name: &str,
    default: T,
    max: T,
) -> Result<T, String> {
    let Some(raw) = optional_env(name)? else {
        return Ok(default);
    };
    raw.parse()
        .ok()
        .filter(|value| (*value >= T::from(1)) && (*value <= max))
        .ok_or_else(|| format!("{name} must be an integer in 1..={max}"))
}
