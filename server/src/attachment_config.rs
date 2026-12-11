use crate::optional_env;
use fukulow_server::blobs::fs::FsBlobStore;
use std::{io::ErrorKind, path::PathBuf};

pub async fn open() -> Result<Option<FsBlobStore>, String> {
    match optional_env("FUKULOW_ATTACHMENTS")?.as_deref() {
        None | Some("disabled") => Ok(None),
        Some("fs") => {
            let directory = std::env::var_os("FUKULOW_ATTACHMENTS_DIR")
                .filter(|path| !path.is_empty())
                .ok_or("FUKULOW_ATTACHMENTS_DIR must name an existing private directory")?;
            FsBlobStore::new(PathBuf::from(directory))
                .await
                .map(Some)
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
