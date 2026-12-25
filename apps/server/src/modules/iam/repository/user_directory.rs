//! Durable administrative profiles and serialized account suspension.

use laravel::db;
use time::OffsetDateTime;

use crate::{
    domain::{ApiError, BusinessCode, invalid},
    modules::{audit::domain::AuditWrite, iam::user_directory::prepare},
    proto::admin::v1::UpdateUserRequest,
    sql_store::{SqlStore, recover_api_error},
    store::{UserRecord, WriteAuth},
};

fn unavailable<T>(_: T) -> ApiError {
    ApiError::new(BusinessCode::ServiceUnavailable)
}

impl SqlStore {
    pub(crate) async fn update_user(
        &self,
        request: &UpdateUserRequest,
        auth: &WriteAuth<'_>,
        now: OffsetDateTime,
        audit: Option<&AuditWrite>,
    ) -> Result<UserRecord, ApiError> {
        db::transaction(async |_tx| {
            self.authorize(auth, now).await?;
            let user_id = &request.user_id;
            let row = db::query!("SELECT id FROM users WHERE id = {user_id} FOR UPDATE")
                .use_write_connection()
                .select_one()
                .await
                .map_err(unavailable)?;
            if row.is_none() {
                return Err(ApiError::new(BusinessCode::NotFound).into());
            }
            let current = self
                .user(user_id)
                .await?
                .ok_or_else(|| ApiError::new(BusinessCode::NotFound))?;
            if let Some(department) = &request.department_id
                && !self.department_exists(department).await?
            {
                return Err(invalid("departmentId", "unknown").into());
            }
            let mut grantable = true;
            if request
                .status
                .as_ref()
                .is_some_and(|status| *status != current.status)
            {
                for role in &current.role_ids {
                    if !self.grantable(auth.operator_user_id, role).await? {
                        grantable = false;
                        break;
                    }
                }
            }
            let next = prepare(current, request, grantable)?;
            db::query!(
                "UPDATE users SET display_name = {next.display_name}, department_id = \
                 {next.department_id},
                 status = {next.status}, revision = {next.revision} WHERE id = {user_id}"
            )
            .update()
            .await
            .map_err(unavailable)?;
            if next.status == "DISABLED" {
                Self::revoke_totp_grants(user_id).await?;
                db::query!("DELETE FROM admin_sessions WHERE user_id = {user_id}")
                    .delete()
                    .await
                    .map_err(unavailable)?;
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
