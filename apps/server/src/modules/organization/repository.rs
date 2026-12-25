//! PostgreSQL directory reads and transactional changes.

use laravel::db::{self, AnyRow};
use time::OffsetDateTime;

use crate::{
    domain::{ApiError, BusinessCode},
    modules::audit::domain::AuditWrite,
    proto::admin::v1::{DepartmentItem, SaveDepartmentRequest},
    sql_store::{SqlStore, recover_api_error},
    store::WriteAuth,
};

fn unavailable<T>(_: T) -> ApiError {
    ApiError::new(BusinessCode::ServiceUnavailable)
}

impl SqlStore {
    pub(crate) async fn departments(
        &self,
        with_members: bool,
    ) -> Result<Vec<DepartmentItem>, ApiError> {
        db::query!(
            "SELECT id, name, parent_id, revision,
              CASE WHEN {with_members} THEN (SELECT count(*) FROM users WHERE department_id = d.id)
              ELSE NULL END AS member_count
             FROM admin_departments d ORDER BY name, id LIMIT 501"
        )
        .use_write_connection()
        .select()
        .await
        .map_err(unavailable)?
        .iter()
        .map(item)
        .collect()
    }

    pub(crate) async fn department_exists(&self, id: &str) -> Result<bool, ApiError> {
        Ok(
            db::query!("SELECT id FROM admin_departments WHERE id = {id}")
                .use_write_connection()
                .select_one()
                .await
                .map_err(unavailable)?
                .is_some(),
        )
    }

    pub(crate) async fn save_department(
        &self,
        request: &SaveDepartmentRequest,
        auth: &WriteAuth<'_>,
        now: OffsetDateTime,
        audit: Option<&AuditWrite>,
    ) -> Result<DepartmentItem, ApiError> {
        db::transaction(async |_tx| {
            self.authorize(auth, now).await?;
            let items = self.departments(true).await?;
            let next = super::domain::prepare(&items, request)?;
            if request.delete {
                let referenced = db::query!(
                    "SELECT id FROM access_applications WHERE department_id = {next.id} LIMIT 1"
                )
                .use_write_connection()
                .select_one()
                .await
                .map_err(unavailable)?;
                if referenced.is_some() {
                    return Err(ApiError::new(BusinessCode::RevisionConflict).into());
                }
                db::query!("DELETE FROM admin_departments WHERE id = {next.id}")
                    .delete()
                    .await
                    .map_err(unavailable)?;
            } else if request.id.is_some() {
                db::query!(
                    "UPDATE admin_departments SET name = {next.name}, parent_id = \
                     {next.parent_id},
                     revision = {next.revision} WHERE id = {next.id}"
                )
                .update()
                .await
                .map_err(unavailable)?;
            } else {
                db::query!(
                    "INSERT INTO admin_departments (id, name, parent_id, revision)
                     VALUES ({next.id}, {next.name}, {next.parent_id}, {next.revision})"
                )
                .insert()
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

fn item(row: &AnyRow) -> Result<DepartmentItem, ApiError> {
    let members: Option<i64> = row.try_get("member_count").map_err(unavailable)?;
    Ok(DepartmentItem {
        id: row.try_get("id").map_err(unavailable)?,
        name: row.try_get("name").map_err(unavailable)?,
        parent_id: row.try_get("parent_id").map_err(unavailable)?,
        revision: row.try_get("revision").map_err(unavailable)?,
        member_count: members.map(|count| i32::try_from(count).unwrap_or(i32::MAX)),
    })
}
