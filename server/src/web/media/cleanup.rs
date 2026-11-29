use crate::engine::{EngineError, MediaStore, media::Media};
use crate::web::{App, admission};

type ObjectLock = tokio::sync::OwnedMutexGuard<()>;

pub(crate) fn start_cleanup(app: App) {
    if app.media.is_none() {
        return;
    }
    tokio::spawn(async move {
        let normal = std::time::Duration::from_secs(app.config.media.cleanup_interval);
        let retry = normal.min(std::time::Duration::from_secs(60));
        let mut delay = std::time::Duration::ZERO;
        loop {
            if app.stopping.load(std::sync::atomic::Ordering::SeqCst) {
                break;
            }
            tokio::select! {
                () = app.shutdown.notified() => break,
                () = tokio::time::sleep(delay) => {},
            }
            if app.stopping.load(std::sync::atomic::Ordering::SeqCst) {
                break;
            }
            let result = tokio::select! {
                () = app.shutdown.notified() => break,
                result = tokio::time::timeout(std::time::Duration::from_secs(20), cleanup(&app)) => result,
            };
            delay = match result {
                Ok(Ok(true)) => normal,
                Ok(Ok(false)) => retry,
                Ok(Err(message)) => {
                    tracing::warn!(%message, "Media cleanup deferred");
                    retry
                }
                Err(_) => {
                    tracing::warn!("Media cleanup time budget reached; continuing shortly");
                    retry
                }
            };
        }
    });
}

async fn cleanup_db<T, F>(
    app: &App,
    work: impl FnOnce(MediaStore) -> F + Send + 'static,
) -> Result<T, String>
where
    T: Send + 'static,
    F: std::future::Future<Output = Result<T, EngineError>> + Send + 'static,
{
    let permit = app.io_permit()?;
    let app = app.clone();
    admission::spawn_io(permit, async move {
        let store = app
            .inspect_engine(|engine, _| Ok::<_, EngineError>(engine.media_store()))
            .await
            .map_err(String::from)?;
        work(store).await.map_err(String::from)
    })
    .await
    .map_err(EngineError::unavailable)?
}
async fn delete_media(app: App, media: Media) -> Result<(Media, ObjectLock), String> {
    let storage = app.media.as_ref().ok_or("Storage unavailable.")?;
    let lock = storage.lock_media(&media.id)?;
    let keys =
        std::collections::BTreeSet::from([format!("uploads/{}", media.id), media.final_key()]);
    storage.delete_keys(&keys).await?;
    Ok((media, lock))
}

async fn delete_staging(app: App, id: String) -> Result<(String, ObjectLock), String> {
    let storage = app.media.as_ref().ok_or("Storage unavailable.")?;
    let lock = storage.lock_media(&id)?;
    storage.delete(&format!("uploads/{id}")).await?;
    Ok((id, lock))
}

// Return successful deletion jobs with their locks still held for acknowledgement.
async fn delete_batch<Item, Record, Work>(
    app: &App,
    items: Vec<Item>,
    delete: impl Fn(App, Item) -> Work,
) -> (Vec<Record>, usize)
where
    Record: Send + 'static,
    Work: std::future::Future<Output = Result<Record, String>> + Send + 'static,
{
    const CONCURRENCY: usize = 4;

    let mut items = items.into_iter();
    let mut jobs = tokio::task::JoinSet::new();
    let mut completed = Vec::new();
    let mut failed = 0;
    for item in items.by_ref().take(CONCURRENCY) {
        jobs.spawn(delete(app.clone(), item));
    }
    while let Some(result) = jobs.join_next().await {
        match result {
            Ok(Ok(record)) => completed.push(record),
            _ => failed += 1,
        }
        if let Some(item) = items.next() {
            jobs.spawn(delete(app.clone(), item));
        }
    }
    (completed, failed)
}

pub(in crate::web) async fn cleanup(app: &App) -> Result<bool, String> {
    if app.media.is_none() {
        return Ok(true);
    }
    let start = std::time::Instant::now();
    let attempted_before = crate::engine::media::timestamp();
    let mut deleted = 0;
    let mut failed = 0;
    loop {
        let rows = cleanup_db(app, move |store| async move {
            store.expired(attempted_before).await
        })
        .await?;
        let count = rows.len();
        let (completed, batch_failures) = delete_batch(app, rows, delete_media).await;
        failed += batch_failures;
        if !completed.is_empty() {
            deleted += completed.len();
            cleanup_db(app, move |store| async move {
                // Retain every object lock through the detached acknowledgement.
                let records: Vec<_> = completed.iter().map(|(media, _)| media.clone()).collect();
                store.cleanup_done(&records, &[]).await?;
                drop(completed);
                Ok(())
            })
            .await?;
        }
        if count < app.config.media.cleanup_batch {
            break;
        }
    }
    loop {
        let ids = cleanup_db(app, move |store| async move {
            store.staging(attempted_before).await
        })
        .await?;
        let count = ids.len();
        let (completed, batch_failures) = delete_batch(app, ids, delete_staging).await;
        failed += batch_failures;
        if !completed.is_empty() {
            cleanup_db(app, move |store| async move {
                let ids: Vec<_> = completed.iter().map(|(id, _)| id.clone()).collect();
                store.cleanup_done(&[], &ids).await?;
                drop(completed);
                Ok(())
            })
            .await?;
        }
        if count < app.config.media.cleanup_batch {
            break;
        }
    }
    tracing::info!(
        deleted,
        failed,
        elapsed_ms = start.elapsed().as_millis(),
        "Media cleanup finished"
    );
    Ok(failed == 0)
}
