//! Streaming reads for attachment contents.
//!
//! Attachments can be hundreds of megabytes, so the daemon never buffers one in
//! memory just to answer `read(2)`. The cache file is a contiguous byte prefix:
//! range requests append to it, and every read is served from the file.

use std::fs::OpenOptions;
use std::io::Write as _;
use std::os::unix::fs::{FileExt, OpenOptionsExt};

use crate::api::types::MediaInfo;
use crate::error::{Error, Result};
use crate::fs::state::{ChatFs, DOWNLOAD_CHUNK};

impl ChatFs {
    pub async fn read_attachment(
        &self,
        _fh: u64,
        info: &MediaInfo,
        offset: u64,
        size: usize,
    ) -> Result<Vec<u8>> {
        let info = self.refresh_media_info(&info.media_id).await?;
        if info.expired {
            return Err(Error::not_found("attachment has expired"));
        }
        if info.size == 0 || offset >= info.size || size == 0 {
            return Ok(Vec::new());
        }
        let wanted = u64::try_from(size).unwrap_or(u64::MAX);
        let end = offset.saturating_add(wanted).min(info.size);
        let slot = self.download_state(&info).await?;
        let state = slot.lock().await;
        let path = &state.path;
        let mut downloaded = match std::fs::metadata(path) {
            Ok(metadata) => metadata.len().min(info.size),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => 0,
            Err(error) => return Err(Error::Io(error)),
        };
        let grew = downloaded < end;
        if downloaded < end {
            let mut file = OpenOptions::new()
                .create(true)
                .append(true)
                .mode(0o600)
                .open(path)
                .map_err(|error| {
                    Error::unavailable(format!("cannot open download cache: {error}"))
                })?;
            while downloaded < end {
                let start = downloaded;
                let remaining = end - start;
                let request = remaining.min(DOWNLOAD_CHUNK);
                let mut chunk = self
                    .inner
                    .api
                    .media_range(&info.media_id, start, request)
                    .await?;
                if chunk.is_empty() {
                    return Err(Error::unavailable(
                        "server returned an empty media range".to_owned(),
                    ));
                }
                let allowed = usize::try_from(request).unwrap_or(usize::MAX);
                chunk.truncate(allowed);
                file.write_all(&chunk).map_err(|error| {
                    Error::unavailable(format!("cannot write download cache: {error}"))
                })?;
                downloaded += chunk.len() as u64;
            }
            file.flush().map_err(|error| {
                Error::unavailable(format!("cannot flush download cache: {error}"))
            })?;
        }
        if grew {
            self.evict_download_cache(path);
        }
        let end = end.min(downloaded);
        let length = usize::try_from(end - offset).unwrap_or(usize::MAX);
        let file = std::fs::File::open(path)
            .map_err(|error| Error::unavailable(format!("cannot open download cache: {error}")))?;
        let mut buffer = vec![0_u8; length];
        let read = file
            .read_at(&mut buffer, offset)
            .map_err(|error| Error::unavailable(format!("cannot read download cache: {error}")))?;
        buffer.truncate(read);
        Ok(buffer)
    }
}
