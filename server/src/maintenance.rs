//! Offline CLI commands. None initialize the server or normalize configuration.
use crate::{
    config::{Config, DatabaseBackend},
    engine,
};
use std::{
    io::Write,
    path::{Path, PathBuf},
};

pub(crate) fn postgres_url() -> Result<String, String> {
    std::env::var("CHAT_DATABASE_URL")
        .ok()
        .filter(|url| !url.trim().is_empty())
        .ok_or_else(|| "PostgreSQL requires CHAT_DATABASE_URL.".into())
}

pub(crate) fn inspect(folder: &Path, config_path: &Path, check: bool) -> Result<(), String> {
    if !folder.is_dir() {
        return Err(format!("Data folder {} does not exist.", folder.display()));
    }
    let backend = Config::read_database_file(config_path)?.backend;
    let url = (backend == DatabaseBackend::Postgres)
        .then(postgres_url)
        .transpose()?;
    let path = folder.join("chat.sqlite");
    if check {
        engine::check_database(&path, url.as_deref())?;
        println!("Database integrity check passed.");
    } else {
        engine::require_current_schema(&path, url.as_deref())?;
        println!("Database schema is current. No migrations to apply.");
    }
    Ok(())
}

pub(crate) fn export(
    data_dir: &Path,
    config_path: &Path,
    destination: Option<&Path>,
) -> Result<(), String> {
    if !data_dir.is_dir() {
        return Err(format!(
            "Data folder {} does not exist.",
            data_dir.display()
        ));
    }
    let (config_bytes, config) = Config::read_existing_file(config_path)?;
    if config.database.backend == DatabaseBackend::Postgres {
        return Err(
            "chatd export only backs up SQLite databases; back up PostgreSQL with pg_dump alongside config.json."
                .into(),
        );
    }
    let source_db = data_dir.join("chat.sqlite");
    if !source_db.is_file() {
        return Err(format!("No SQLite database at {}.", source_db.display()));
    }
    let dest = match destination {
        Some(path) => path.to_path_buf(),
        None => default_export_dir()?,
    };
    if dest.as_os_str().is_empty() {
        return Err("Export directory cannot be empty.".into());
    }
    let abs_data = std::path::absolute(data_dir).map_err(|e| e.to_string())?;
    let abs_dest = std::path::absolute(&dest).map_err(|e| e.to_string())?;
    if abs_dest == abs_data || abs_dest.starts_with(&abs_data) {
        return Err("Export directory must be outside the data directory.".into());
    }
    let created_dir = prepare_empty_dir(&abs_dest)?;
    let target_db = abs_dest.join("chat.sqlite");
    let target_config = abs_dest.join("config.json");
    let result = (|| -> Result<(), String> {
        engine::export_sqlite(&source_db, &target_db).map_err(|e| e.to_string())?;
        set_file_mode_0600(&target_db)?;
        write_new_file_0600(&target_config, &config_bytes)?;
        sync_dir(&abs_dest)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&target_db);
        let _ = std::fs::remove_file(&target_config);
        if created_dir {
            let _ = std::fs::remove_dir(&abs_dest);
        }
    }
    result?;
    println!(
        "Exported configuration and SQLite database to {}.",
        dest.display()
    );
    Ok(())
}

pub(crate) fn transfer(source: &Path) -> Result<(), String> {
    let destination = postgres_url()?;
    let report = engine::transfer_sqlite(source, &destination)?;
    for (table, rows) in report.rows {
        println!("{table}: {rows} verified rows");
    }
    println!("Transfer committed. SQLite source preserved.");
    println!(
        "Set database.backend=postgres in config.json and start chatd with CHAT_DATABASE_URL."
    );
    Ok(())
}

fn prepare_empty_dir(path: &Path) -> Result<bool, String> {
    match std::fs::metadata(path) {
        Ok(meta) => {
            if !meta.is_dir() {
                return Err(format!(
                    "Export destination {} exists and is not a directory.",
                    path.display()
                ));
            }
            let mut entries = std::fs::read_dir(path).map_err(|e| e.to_string())?;
            if entries
                .next()
                .transpose()
                .map_err(|e| e.to_string())?
                .is_some()
            {
                return Err(format!(
                    "Export destination {} must be an empty directory.",
                    path.display()
                ));
            }
            set_dir_mode_0700(path)?;
            Ok(false)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir_all(path).map_err(|e| e.to_string())?;
            set_dir_mode_0700(path)?;
            Ok(true)
        }
        Err(error) => Err(error.to_string()),
    }
}

fn write_new_file_0600(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path).map_err(|e| e.to_string())?;
    file.write_all(bytes).map_err(|e| e.to_string())?;
    file.sync_all().map_err(|e| e.to_string())?;
    Ok(())
}

fn set_dir_mode_0700(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn set_file_mode_0600(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn sync_dir(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    std::fs::File::open(path)
        .and_then(|dir| dir.sync_all())
        .map_err(|e| e.to_string())?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn default_export_dir() -> Result<PathBuf, String> {
    let seconds = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| "System clock is before the Unix epoch.".to_string())?
        .as_secs();
    let days = i64::try_from(seconds / 86_400).map_err(|_| "System clock overflow.".to_string())?;
    let time_of_day = seconds % 86_400;
    let hour = time_of_day / 3600;
    let minute = (time_of_day % 3600) / 60;
    let second = time_of_day % 60;
    let (year, month, day) = civil_from_days(days);
    Ok(PathBuf::from(format!(
        "chatd-export-{year:04}{month:02}{day:02}-{hour:02}{minute:02}{second:02}"
    )))
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}
