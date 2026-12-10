//! Initial administrator provisioning from the server console.

use std::sync::Arc;

use anyhow::{Context, anyhow};
use laravel::{Application, ErrorContext, console::Console, db};

use crate::{
    domain::{Permission, WecomIdentityVerifier},
    service::AppState,
    sql_store::SqlStore,
    store::Store,
};

/// Bind the first administrator to a configured enterprise `WeCom` identity.
#[derive(clap::Parser)]
#[command(name = "admin:bootstrap")]
pub(crate) struct AdminBootstrap {
    /// Internal member `UserID` from the configured `WeCom` tenant.
    #[arg(long)]
    wecom_user_id: String,
    /// Display name for the initial account.
    #[arg(long)]
    display_name: String,
}

#[laravel::console::command]
impl AdminBootstrap {
    async fn handle(self, app: &Application, console: &mut Console) -> laravel::Result<()> {
        let state = app.resolve::<AppState>().await;
        let Store::Sql(store) = &state.store else {
            return Err(anyhow!("admin:bootstrap requires the PostgreSQL store").into());
        };
        let wecom = app.resolve::<Option<Arc<WecomIdentityVerifier>>>().await;
        let wecom = Option::as_ref(&wecom).context(
            "admin:bootstrap requires a configured WeCom provider and an HTTPS public origin",
        )?;
        let subject = wecom
            .subject_for_user_id(&self.wecom_user_id)
            .context("enter a valid internal WeCom UserID")?;
        let display_name = self.display_name.trim();
        if display_name.is_empty()
            || display_name.len() > 100
            || display_name.chars().any(char::is_control)
        {
            return Err(anyhow!(
                "display name must contain 1–100 UTF-8 bytes and no control characters"
            )
            .into());
        }

        let initialized = provision(store, &subject, display_name).await?;
        let message = if initialized {
            "Initial administrator bound. Use WeCom sign-in to enroll TOTP."
        } else {
            "This identity was already used for administrator bootstrap."
        };
        console.line(message);
        Ok(())
    }
}

async fn provision(store: &SqlStore, subject: &str, display_name: &str) -> laravel::Result<bool> {
    db::transaction(async |_tx| {
        store.lock_sensitive_write().await?;

        let initial_subject: Option<String> =
            db::query!("SELECT subject FROM admin_bootstrap WHERE singleton = TRUE")
                .use_write_connection()
                .scalar()
                .await
                .context("read administrator bootstrap state; run migrate --force first")?;
        if let Some(initial_subject) = initial_subject {
            if initial_subject == subject {
                return Ok(false);
            }
            return Err(anyhow!("the first administrator has already been initialized").into());
        }

        let admin_exists: Option<bool> =
            db::query!("SELECT EXISTS (SELECT 1 FROM user_roles WHERE role_id = 'admin')")
                .use_write_connection()
                .scalar()
                .await?;
        if admin_exists != Some(false) {
            return Err(anyhow!("an administrator role assignment already exists").into());
        }

        for permission in Permission::all() {
            let code = permission.code();
            let granted: Option<bool> = db::query!(
                "SELECT EXISTS (SELECT 1 FROM role_permissions WHERE role_id = 'admin' AND \
                 permission_code = {code})"
            )
            .use_write_connection()
            .scalar()
            .await?;
            if granted != Some(true) {
                return Err(
                    anyhow!("the administrator role is missing a required permission").into(),
                );
            }
        }

        db::query!(
            "INSERT INTO users (id, subject, display_name, status, revision) VALUES ({subject}, \
             {subject}, {display_name}, 'ACTIVE', 1) ON CONFLICT (subject) DO NOTHING"
        )
        .insert()
        .await?;
        let active_user: Option<String> = db::query!(
            "SELECT id FROM users WHERE subject = {subject} AND status = 'ACTIVE' FOR UPDATE"
        )
        .use_write_connection()
        .scalar()
        .await?;
        let user_id = active_user.context("the selected WeCom identity is not active")?;
        db::query!("INSERT INTO user_roles (user_id, role_id) VALUES ({user_id}, 'admin')")
            .insert()
            .await?;
        db::query!("INSERT INTO admin_bootstrap (singleton, subject) VALUES (TRUE, {subject})")
            .insert()
            .await?;
        Ok(true)
    })
    .await
}
