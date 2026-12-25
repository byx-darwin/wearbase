//! Durable navigation overrides and their audited mutations.

use laravel::db::{self, AnyRow};
use time::OffsetDateTime;

use crate::{
    domain::{ApiError, BusinessCode},
    modules::{audit::domain::AuditWrite, iam::menu_rules::update},
    proto::admin::v1::{MenuRuleItem, SaveMenuRuleRequest},
    sql_store::{SqlStore, recover_api_error},
    store::WriteAuth,
};

fn unavailable<T>(_: T) -> ApiError {
    ApiError::new(BusinessCode::ServiceUnavailable)
}

impl SqlStore {
    pub(crate) async fn menu_rules(&self) -> Result<Vec<MenuRuleItem>, ApiError> {
        db::query!("SELECT path, title, sort_order, hidden, revision FROM admin_menu_rules")
            .use_write_connection()
            .select()
            .await
            .map_err(unavailable)?
            .iter()
            .map(item)
            .collect()
    }

    pub(crate) async fn save_menu_rule(
        &self,
        request: &SaveMenuRuleRequest,
        expected: i64,
        auth: &WriteAuth<'_>,
        now: OffsetDateTime,
        audit: Option<&AuditWrite>,
    ) -> Result<MenuRuleItem, ApiError> {
        db::transaction(async |_tx| {
            self.authorize(auth, now).await?;
            let previous =
                db::query!("SELECT revision FROM admin_menu_rules WHERE path = {request.path}")
                    .use_write_connection()
                    .select_one()
                    .await
                    .map_err(unavailable)?
                    .map_or(Ok(0), |row| row.try_get("revision").map_err(unavailable))?;
            let next = update(request, previous, expected)?;
            let result = db::query!(
                "INSERT INTO admin_menu_rules (path, title, sort_order, hidden, revision)
                 VALUES ({next.path}, {next.title}, {next.sort_order}, {next.hidden}, \
                 {next.revision})
                 ON CONFLICT (path) DO UPDATE SET title = EXCLUDED.title, sort_order = \
                 EXCLUDED.sort_order,
                   hidden = EXCLUDED.hidden, revision = EXCLUDED.revision
                 WHERE admin_menu_rules.revision = {expected}"
            )
            .insert()
            .await
            .map_err(unavailable)?;
            if result.rows_affected() == 0 {
                return Err(ApiError::new(BusinessCode::RevisionConflict).into());
            }
            if let Some(audit) = audit {
                self.append_audit(&audit.event).await?;
            }
            Ok(next)
        })
        .await
        .map_err(|error| recover_api_error(&error))
    }
}

fn item(row: &AnyRow) -> Result<MenuRuleItem, ApiError> {
    Ok(MenuRuleItem {
        path: row.try_get("path").map_err(unavailable)?,
        title: row.try_get("title").map_err(unavailable)?,
        sort_order: row.try_get("sort_order").map_err(unavailable)?,
        hidden: row.try_get("hidden").map_err(unavailable)?,
        revision: row.try_get("revision").map_err(unavailable)?,
    })
}
