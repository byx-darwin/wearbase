//! Department identifiers and directory invariants for both persistence adapters.

use crate::{
    domain::{ApiError, BusinessCode, invalid},
    proto::admin::v1::{DepartmentItem, SaveDepartmentRequest},
};

const MAX_DEPARTMENTS: usize = 500;

pub(crate) fn valid_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub(crate) fn prepare(
    departments: &[DepartmentItem],
    request: &SaveDepartmentRequest,
) -> Result<DepartmentItem, ApiError> {
    let mut next = if let Some(id) = &request.id {
        let current = departments
            .iter()
            .find(|item| item.id == *id)
            .ok_or_else(|| ApiError::new(BusinessCode::NotFound))?;
        if current.revision != request.expected_revision {
            return Err(ApiError::new(BusinessCode::RevisionConflict));
        }
        if request.delete {
            if departments
                .iter()
                .any(|item| item.parent_id.as_ref() == Some(id))
                || current.member_count.is_some_and(|count| count > 0)
            {
                return Err(ApiError::new(BusinessCode::RevisionConflict));
            }
            return Ok(current.clone());
        }
        DepartmentItem {
            revision: current.revision.saturating_add(1),
            ..current.clone()
        }
    } else {
        if request.delete || request.expected_revision != 0 {
            return Err(invalid("id", "required"));
        }
        if departments.len() >= MAX_DEPARTMENTS {
            return Err(invalid("name", "directory_full"));
        }
        DepartmentItem {
            id: crate::shared::random::random_hex(16)?,
            revision: 1,
            ..DepartmentItem::default()
        }
    };

    let name = request.name.trim();
    if name.is_empty() || name.len() > 80 || name.chars().any(char::is_control) {
        return Err(invalid("name", "invalid"));
    }
    let parent_id = request.parent_id.as_deref();
    let mut ancestor = parent_id;
    for _ in 0..=departments.len() {
        let Some(id) = ancestor else { break };
        if id == next.id {
            return Err(invalid("parentId", "cycle"));
        }
        ancestor = departments
            .iter()
            .find(|item| item.id == id)
            .ok_or_else(|| invalid("parentId", "unknown"))?
            .parent_id
            .as_deref();
    }
    if ancestor.is_some() {
        return Err(invalid("parentId", "cycle"));
    }
    let folded = name.to_lowercase();
    if departments.iter().any(|item| {
        item.id != next.id
            && item.parent_id.as_deref() == parent_id
            && item.name.to_lowercase() == folded
    }) {
        return Err(invalid("name", "duplicate"));
    }
    name.clone_into(&mut next.name);
    next.parent_id.clone_from(&request.parent_id);
    Ok(next)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_should_validate_the_proposed_tree_before_persisting_a_department() {
        let parent = DepartmentItem {
            id: "a".repeat(32),
            name: "Root".into(),
            revision: 3,
            ..Default::default()
        };
        let child = DepartmentItem {
            id: "b".repeat(32),
            name: "Child".into(),
            parent_id: Some(parent.id.clone()),
            ..Default::default()
        };
        let tree = [parent, child];
        let mut request = SaveDepartmentRequest {
            id: Some(tree[0].id.clone()),
            name: " Updated ".into(),
            expected_revision: 3,
            parent_id: Some(tree[1].id.clone()),
            ..Default::default()
        };
        assert!(
            matches!(prepare(&tree, &request), Err(e) if e.code() == BusinessCode::InvalidField)
        );
        request.parent_id = None;
        request.delete = true;
        assert!(
            matches!(prepare(&tree, &request), Err(e) if e.code() == BusinessCode::RevisionConflict)
        );
        request.delete = false;
        assert!(
            matches!(prepare(&tree, &request), Ok(item) if item.revision == 4 && item.name == "Updated")
        );
        request.expected_revision = 2;
        assert!(
            matches!(prepare(&tree, &request), Err(e) if e.code() == BusinessCode::RevisionConflict)
        );
    }
}
