//! Initial administrator provisioning from the server console.

use anyhow::{Context, anyhow};
use laravel::{Application, ErrorContext, console::Console, db};

use crate::{
    domain::{EnterpriseProvider, Permission},
    service::AppState,
    sql_store::SqlStore,
    store::Store,
};

/// Bind the first administrator to the configured enterprise login channel.
#[derive(clap::Parser)]
#[command(name = "admin:bootstrap", group(clap::ArgGroup::new("identity").required(true)))]
pub(crate) struct AdminBootstrap {
    /// Internal member `UserID` from the configured `WeCom` tenant.
    #[arg(long, group = "identity")]
    wecom_user_id: Option<String>,
    /// Internal member `UserID` from the configured `DingTalk` organization.
    #[arg(long, group = "identity")]
    dingtalk_user_id: Option<String>,
    /// Internal member `user_id` from the configured Feishu tenant.
    #[arg(long, group = "identity")]
    feishu_user_id: Option<String>,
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
        let (provider, user_id, sign_in_name) = match (
            self.wecom_user_id.as_deref(),
            self.dingtalk_user_id.as_deref(),
            self.feishu_user_id.as_deref(),
        ) {
            (Some(user_id), None, None) => (EnterpriseProvider::Wecom, user_id, "WeCom"),
            (None, Some(user_id), None) => (EnterpriseProvider::Dingtalk, user_id, "DingTalk"),
            (None, None, Some(user_id)) => (EnterpriseProvider::Feishu, user_id, "Feishu"),
            _ => return Err(anyhow!("provide exactly one enterprise member UserID").into()),
        };
        if state.config.enterprise != Some(provider) || !state.verifier.supports(provider) {
            return Err(anyhow!(
                "admin:bootstrap requires the selected {sign_in_name} provider and an HTTPS \
                 public origin"
            )
            .into());
        }
        let subject = state
            .verifier
            .bootstrap_subject(provider, user_id)
            .with_context(|| format!("enter a valid internal {sign_in_name} UserID"))?;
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
        if initialized {
            console.line(format!(
                "Initial administrator bound. Use {sign_in_name} sign-in to enroll TOTP."
            ));
        } else {
            console.line("This identity was already used for administrator bootstrap.");
        }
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
        let user_id = active_user.context("the selected enterprise identity is not active")?;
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
