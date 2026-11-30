use super::*;
use axum::{extract::State, http::HeaderMap};

#[derive(serde::Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum AccountUpdate {
    Rename {
        name: String,
    },
    ChangePassword {
        old_password: String,
        new_password: String,
    },
}

pub(super) async fn update(
    State(app): State<App>,
    headers: HeaderMap,
    Json(update): Json<AccountUpdate>,
) -> Result<Json<serde_json::Value>, ApiError> {
    security::check_origin(&app, &headers)?;
    let permit = app.io_permit()?;
    admission::spawn_io(permit, async move {
        let (identity, store) =
            media::native_context(&app, media::Access::Browser(headers.clone())).await?;
        match update {
            AccountUpdate::Rename { name } => {
                if !rename(&app, identity, name).await? {
                    store.health().await?;
                }
            }
            AccountUpdate::ChangePassword {
                old_password,
                new_password,
            } => {
                commands::change_password(&app, headers, identity.user, old_password, new_password)
                    .await?;
            }
        }
        Ok(Json(json!({"ok":true})))
    })
    .await?
}

async fn rename(app: &App, identity: media::Identity, name: String) -> Result<bool, ApiError> {
    let _account = app
        .admission
        .http(identity.account.clone())
        .map_err(crate::engine::EngineError::Unavailable)?;
    let ordering = app.mutations.metadata().await?;
    let read = app
        .with_metadata(&ordering, {
            let identity = identity.clone();
            move |engine| -> Result<_, ApiError> {
                media::verify_identity(&identity, engine)?;
                Ok(engine.read_self_rename(&identity.user, &name)?)
            }
        })
        .await?;
    let Some(read) = read else {
        return Ok(false);
    };
    let references = read.read().await?;
    let pending = app
        .with_metadata(&ordering, {
            let identity = identity.clone();
            move |engine| -> Result<_, ApiError> {
                media::verify_identity(&identity, engine)?;
                let (_, pending) =
                    engine.prepare_referenced_rename(Some(&identity.user), references)?;
                Ok(pending)
            }
        })
        .await?
        .save()
        .await?;
    let changes = app.changes.clone();
    app.with_metadata(&ordering, move |engine| -> Result<_, ApiError> {
        let delivery = media::verify_identity(&identity, engine);
        engine.publish_metadata(pending)?;
        let _ = changes.send(Change::Metadata(engine.metadata_change()));
        delivery?;
        Ok(true)
    })
    .await
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::web::media::tests::{app, request};

    #[tokio::test]
    async fn account_updates_use_account_grants_without_command_access() {
        let app = app(Engine::open(std::path::Path::new(":memory:")).unwrap());
        let account = {
            let mut engine = app.engine().unwrap();
            let hash = crate::engine::hash_password("old password").unwrap();
            engine.provision("bob", hash.clone(), false, true).unwrap();
            engine.login("bob".into(), "bob", &hash, None).unwrap();
            engine
                .login("other-device".into(), "bob", &hash, None)
                .unwrap();
            engine.execute(None, None, "/revoke bob user").unwrap();
            engine.account_id("bob").unwrap().to_owned()
        };
        let path = "/api/account";
        assert_eq!(
            request(
                &app,
                "bob",
                "POST",
                path,
                json!({"action":"rename", "name":"robert"})
            )
            .await
            .0,
            StatusCode::FORBIDDEN,
        );
        {
            let mut engine = app.engine().unwrap();
            for grant in ["w:account.rename.own", "w:account.password.own"] {
                engine
                    .execute(None, None, &format!("/grant bob @account:bob {grant}"))
                    .unwrap();
            }
            assert!(engine.require_command(Some("bob"), None, "/user").is_err());
        }
        let change = |old| json!({"action":"change_password", "old_password":old, "new_password":"new password"});
        assert_eq!(
            request(&app, "bob", "POST", path, change("incorrect"))
                .await
                .0,
            StatusCode::BAD_REQUEST,
        );
        assert_eq!(
            request(&app, "bob", "GET", "/api/session", json!(null))
                .await
                .0,
            StatusCode::OK
        );
        assert_eq!(
            request(&app, "bob", "POST", path, change("old password"))
                .await
                .0,
            StatusCode::OK,
        );
        assert_eq!(
            request(&app, "other-device", "GET", "/api/session", json!(null))
                .await
                .0,
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            request(
                &app,
                "bob",
                "POST",
                path,
                json!({"action":"rename", "name":"robert"})
            )
            .await
            .0,
            StatusCode::OK,
        );
        let (status, snapshot) = request(&app, "bob", "GET", "/api/me", json!(null)).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(snapshot["username"], "robert");
        assert_eq!(snapshot["account_access"]["id"], account);
    }
}
