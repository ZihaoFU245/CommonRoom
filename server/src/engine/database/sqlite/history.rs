//! Sqlite history SQL and coherent native reader snapshots.
use super::super::{
    Error, Result,
    history::{
        AuthorRead, CleanupCounts, PageRead, PageResult, UnreadBatch, UnreadRead, attach_reactions,
        author_selection, count, decode_message, unsigned,
    },
    message::number,
};
use crate::engine::Message;
use sqlx::{Connection as _, SqliteConnection};

macro_rules! page_sql {
    ($direction:literal) => {
        concat!(
            r#"WITH anchor AS MATERIALIZED (
 SELECT sequence FROM messages WHERE ?5 IS NOT NULL AND conversation=?1 AND sequence<=?5
 ORDER BY sequence DESC LIMIT 1 OFFSET (?4 / 2)
), coordinates AS MATERIALIZED (
 SELECT (SELECT revision FROM entities WHERE kind IN ('room','private') AND json_extract(json,'$.id')=?1) AS revision,
        (SELECT min(sequence) FROM messages WHERE conversation=?1) AS oldest,
        (SELECT max(sequence) FROM messages WHERE conversation=?1) AS newest,
        coalesce((SELECT sequence FROM anchor),0) AS anchor
), page AS MATERIALIZED (
 SELECT m.sequence,m.json FROM messages m
 WHERE conversation=?1
 AND sequence>=CASE WHEN ?5 IS NULL THEN ?2 ELSE max(1,(SELECT anchor FROM coordinates)) END
 AND sequence<=?3 ORDER BY sequence "#,
            $direction,
            r#" LIMIT ?4
)
SELECT c.revision,c.oldest,c.newest,c.anchor,p.json,
       (SELECT json_group_array(json_array(reaction,username))
        FROM reactions WHERE conversation=?1 AND sequence=p.sequence)
FROM coordinates c LEFT JOIN page p ON true ORDER BY p.sequence "#,
            $direction
        )
    };
}

// A single statement reads the entity revision, the bounded page and the
// conversation edges from the same SQLite snapshot.
pub(crate) const PAGE_ASC_SQL: &str = page_sql!("ASC");
const PAGE_DESC_SQL: &str = page_sql!("DESC");
pub(crate) const CLEANUP_COUNTS_SQL: &str = "SELECT targets.value,count(DISTINCT m.sequence),count(refs.media_id) FROM json_each(?1) AS targets LEFT JOIN messages AS m ON m.conversation=targets.value AND json_extract(m.json,'$.time')<?2 LEFT JOIN message_media AS refs ON refs.conversation=m.conversation AND refs.sequence=m.sequence GROUP BY targets.value";

pub(in crate::engine::database) async fn page(
    db: &mut SqliteConnection,
    request: &PageRead<'_>,
) -> Result<PageResult> {
    let limit =
        i64::try_from(request.limit).map_err(|_| Error::Conversion("Invalid history limit"))?;
    let (lower, upper, ascending) = request.interval(0);
    let sql = if ascending {
        PAGE_ASC_SQL
    } else {
        PAGE_DESC_SQL
    };
    type Row = (
        Option<i64>,
        Option<i64>,
        Option<i64>,
        i64,
        Option<String>,
        String,
    );
    let rows: Vec<Row> = sqlx::query_as(sql)
        .bind(request.conversation)
        .bind(number(lower)?)
        .bind(number(upper)?)
        .bind(limit)
        .bind(request.range.around.map(number).transpose()?)
        .fetch_all(db)
        .await?;
    let Some((stored, oldest, newest, anchor, ..)) = rows.first() else {
        return Err(Error::Conversion("History page missing coordinates"));
    };
    if *stored != Some(number(request.revision)?) {
        return Err(Error::RevisionConflict);
    }
    let (lower, upper, ascending) = request.interval(unsigned(*anchor)?);
    let oldest = oldest.map(unsigned).transpose()?;
    let newest = newest.map(unsigned).transpose()?;
    let mut messages = Vec::with_capacity(rows.len());
    for (_, _, _, _, raw, reactions) in rows {
        if let Some(raw) = raw {
            let mut message = decode_message(&raw)?;
            let reactions: Vec<(String, String)> = serde_json::from_str(&reactions)
                .map_err(|_| Error::Conversion("Invalid history reaction batch"))?;
            message.reactions.clear();
            for (reaction, user) in reactions {
                message.reactions.entry(reaction).or_default().insert(user);
            }
            messages.push(message);
        }
    }
    let (messages, sizes, before, after) = request.finish(messages, lower, upper, ascending)?;
    Ok(PageResult {
        messages,
        sizes,
        has_before: oldest.is_some_and(|sequence| sequence < before),
        has_after: newest.is_some_and(|sequence| sequence > after),
    })
}
async fn reactions(db: &mut SqliteConnection, id: &str, messages: &mut [Message]) -> Result<()> {
    let Some(low) = messages.iter().map(|m| m.sequence).min() else {
        return Ok(());
    };
    let high = messages.iter().map(|m| m.sequence).max().unwrap_or(low);
    let rows: Vec<(i64,String,String)> = sqlx::query_as("SELECT sequence,reaction,username FROM reactions WHERE conversation=?1 AND sequence BETWEEN ?2 AND ?3")
        .bind(id).bind(number(low)?).bind(number(high)?).fetch_all(db).await?;
    attach_reactions(messages, rows)
}
pub(in crate::engine::database) async fn author_witnesses(
    db: &mut SqliteConnection,
    requests: &[AuthorRead<'_>],
) -> Result<Vec<Option<String>>> {
    if let [request] = requests {
        return Ok(vec![sqlx::query_scalar("SELECT m.conversation FROM json_each(?1) c JOIN messages m ON m.conversation=c.value WHERE json_extract(m.json,'$.from')=?2 LIMIT 1")
            .bind(serde_json::to_string(request.conversations).map_err(|_| Error::Conversion("Cannot serialize conversation selection"))?)
            .bind(request.author).fetch_optional(db).await?]);
    }
    Ok(sqlx::query_scalar("SELECT (SELECT m.conversation FROM json_each(json_extract(?1,'$[0][' || json_extract(p.value,'$[0]') || ']')) c JOIN messages m ON m.conversation=c.value WHERE json_extract(m.json,'$.from')=json_extract(p.value,'$[1]') ORDER BY m.conversation LIMIT 1) FROM json_each(?1,'$[1]') p ORDER BY CAST(p.key AS INTEGER)").bind(author_selection(requests)?).fetch_all(db).await?)
}
pub(in crate::engine::database) async fn contains_sequence(
    db: &mut SqliteConnection,
    id: &str,
    sequence: u64,
) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM messages WHERE conversation=?1 AND sequence=?2)",
    )
    .bind(id)
    .bind(number(sequence)?)
    .fetch_one(db)
    .await?)
}
pub(in crate::engine::database) async fn locate(
    db: &mut SqliteConnection,
    id: &str,
) -> Result<Option<(String, Message)>> {
    let mut snapshot = db.begin().await?;
    let result = locate_in(&mut snapshot, id).await;
    snapshot.rollback().await?;
    result
}
async fn locate_in(db: &mut SqliteConnection, id: &str) -> Result<Option<(String, Message)>> {
    let row: Option<(String, String)> =
        sqlx::query_as("SELECT conversation,json FROM messages WHERE json_extract(json,'$.id')=?1")
            .bind(id)
            .fetch_optional(&mut *db)
            .await?;
    let Some((conversation, raw)) = row else {
        return Ok(None);
    };
    let mut message = decode_message(&raw)?;
    reactions(db, &conversation, std::slice::from_mut(&mut message)).await?;
    Ok(Some((conversation, message)))
}
pub(in crate::engine::database) async fn cleanup_counts(
    db: &mut SqliteConnection,
    ids: &[String],
    cutoff: u64,
) -> Result<CleanupCounts> {
    let mut snapshot = db.begin().await?;
    let result = cleanup_counts_in(&mut snapshot, ids, cutoff).await;
    snapshot.rollback().await?;
    result
}
async fn cleanup_counts_in(
    db: &mut SqliteConnection,
    ids: &[String],
    cutoff: u64,
) -> Result<CleanupCounts> {
    let mut totals = CleanupCounts::new();
    for batch in ids.chunks(256) {
        let rows: Vec<(String, i64, i64)> = sqlx::query_as(CLEANUP_COUNTS_SQL)
            .bind(
                serde_json::to_string(batch)
                    .map_err(|_| Error::Conversion("Cannot serialize cleanup selection"))?,
            )
            .bind(number(cutoff)?)
            .fetch_all(&mut *db)
            .await?;
        for (id, messages, attachments) in rows {
            totals.insert(id, (count(messages)?, count(attachments)?));
        }
    }
    Ok(totals)
}
const UNREADS_SQL: &str = r#"
WITH input AS (
 SELECT CAST(key AS INTEGER) AS ordinal,
        value ->> '$.conversation' AS id,
        value ->> '$.read' AS cursor,
        value ->> '$.revision' AS revision,
        value ->> '$.old_read' AS old_read,
        value ->> '$.old_revision' AS old_revision,
        value ->> '$.old_count' AS old_count,
        value ->> '$.old_first' AS old_first,
        value ->> '$.old_through' AS old_through,
        value ->> '$.old_oldest' AS old_oldest
 FROM json_each(?1)
), coordinates AS MATERIALIZED (
 SELECT i.*,e.revision AS stored,coalesce(r.oldest,0) AS oldest,
        coalesce((SELECT max(sequence) FROM messages WHERE conversation=i.id),0) AS through
 FROM input i
 LEFT JOIN entities e ON e.kind IN ('room','private') AND json_extract(e.json,'$.id')=i.id
 LEFT JOIN retention r ON r.conversation=i.id
), hints AS MATERIALIZED (
 SELECT *, CASE WHEN stored=revision AND cursor>=old_read AND through>=old_through
         AND (oldest=old_oldest OR old_through=0)
         THEN (SELECT json_array(count(*),count(*) FILTER (
                 WHERE sequence>cursor AND json_extract(json,'$.from')!=?2))
               FROM messages WHERE conversation=id AND sequence>old_through) END AS appended
 FROM coordinates
), deltas AS MATERIALIZED (
 SELECT *, CASE WHEN revision-old_revision=(appended ->> '$[0]')
         THEN CASE WHEN cursor=old_read THEN 0 ELSE (
           SELECT count(*) FROM messages WHERE conversation=id AND sequence>old_read
           AND sequence<=min(cursor,old_through) AND json_extract(json,'$.from')!=?2
         ) END END AS removed
 FROM hints
), totals AS MATERIALIZED (
 SELECT *, CASE WHEN old_count>=removed THEN old_count-removed+(appended ->> '$[1]') END AS incremental,
        CASE WHEN stored=revision AND NOT coalesce(old_count>=removed,false) THEN (
          SELECT json_array(count(*),min(sequence)) FROM messages
          WHERE conversation=id AND sequence>cursor AND json_extract(json,'$.from')!=?2
        ) END AS full
 FROM deltas
)
SELECT stored,incremental IS NOT NULL,oldest,through,coalesce(incremental,full ->> '$[0]',0),
       CASE WHEN incremental IS NULL THEN full ->> '$[1]'
            WHEN incremental=0 THEN NULL
            WHEN old_first>cursor THEN old_first
            ELSE (SELECT min(sequence) FROM messages
                  WHERE conversation=id AND sequence>cursor AND json_extract(json,'$.from')!=?2)
       END
FROM totals ORDER BY ordinal
"#;

pub(in crate::engine::database) async fn unreads(
    db: &mut SqliteConnection,
    user: &str,
    requests: &[UnreadRead<'_>],
) -> Result<UnreadBatch> {
    match read_unreads(db, user, requests).await {
        Ok(batch) => Ok(batch),
        Err(_) => {
            // A broken conversation or cursor must not hide healthy conversations.
            // Keep the normal path to one statement and isolate failed reads here.
            let mut batch = UnreadBatch {
                results: Vec::with_capacity(requests.len()),
                full: 0,
                incremental: 0,
            };
            for request in requests {
                match read_unreads(db, user, std::slice::from_ref(request)).await {
                    Ok(result) => {
                        batch.results.extend(result.results);
                        batch.full += result.full;
                        batch.incremental += result.incremental;
                    }
                    Err(error) => batch.results.push(Err(error)),
                }
            }
            Ok(batch)
        }
    }
}

async fn read_unreads(
    db: &mut SqliteConnection,
    user: &str,
    requests: &[UnreadRead<'_>],
) -> Result<UnreadBatch> {
    let inputs = super::super::history::unread_inputs(requests);
    let inputs = serde_json::to_string(&inputs)
        .map_err(|_| Error::Conversion("Cannot serialize unread batch"))?;
    let rows = sqlx::query_as(UNREADS_SQL)
        .bind(inputs)
        .bind(user)
        .fetch_all(db)
        .await?;
    super::super::history::decode_unreads(requests, rows)
}
