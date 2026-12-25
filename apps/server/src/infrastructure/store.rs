//! Shared store dispatch and in-memory state for the business modules.
//!
//! All mutable state is guarded by a single async mutex so read-modify-write
//! sequences (approval with role grant, challenge consumption, confirmation
//! consumption) are atomic. The production PostgreSQL schema lives in
//! `database/migrations`; this store is the deterministic stand-in used by
//! unit and integration tests and local single-instance runs.

mod admission;
mod audit;
mod iam;
mod quota;
mod sessions;

use std::{collections::HashMap, fmt, sync::Arc};

use secrecy::{ExposeSecret, SecretString};
use time::OffsetDateTime;
use tokio::sync::Mutex;

use crate::{
    domain::{ApiError, BusinessCode, Confirmation, ConfirmationService, Permission, TotpSecret},
    modules::{
        audit::domain::{AuditQuery, AuditRow, AuditWrite},
        iam::{
            role_grants::{self, ActorScope, GrantScopeChange},
            step_up::{
                RoleAssignment, RolePermissionsChange, STEP_UP_OPERATIONS, StepUpAction,
                StepUpPolicy,
            },
        },
        identity::totp::Check,
        quota::domain::{Endpoint, Quota, QuotaRule, RequestRules, RuleTarget, RuleWithDefault},
    },
    proto::admin::v1::{ApplicationStatus, ReviewDecision},
};

mod departments;
pub(crate) mod integration;
mod menu_rules;
mod profile_email;
mod replacement;
mod user_directory;

/// A shared, cloneable handle to the in-memory store.
#[derive(Debug, Clone)]
pub struct MemoryStore {
    inner: Arc<Mutex<State>>,
}

#[derive(Debug)]
struct State {
    applications: HashMap<String, ApplicationRecord>,
    // Insertion order breaks ties when several submissions use the same clock tick.
    submissions: Vec<(String, OffsetDateTime)>,
    departments: HashMap<String, crate::proto::admin::v1::DepartmentItem>,
    users: HashMap<String, UserRecord>,
    roles: HashMap<String, RoleRecord>,
    totp: HashMap<String, TotpBinding>,
    challenges: HashMap<String, ChallengeRecord>,
    login_states: HashMap<String, LoginStateRecord>,
    proofs: HashMap<String, ProofRecord>,
    sessions: HashMap<String, SessionRecord>,
    profile_emails: HashMap<String, crate::modules::identity::email::ProfileEmail>,
    confirmations: ConfirmationService,
    audit: MemoryAudit,
    integrations: integration::IntegrationData,
    endpoint_rules: HashMap<Endpoint, QuotaRule>,
    menu_rules: HashMap<String, crate::proto::admin::v1::MenuRuleItem>,
    default_quota_rule: QuotaRule,
    personal_rules: HashMap<String, QuotaRule>,
    step_up_policies: HashMap<StepUpAction, StepUpPolicy>,
}

/// An access application record.
#[derive(Debug, Clone)]
pub struct ApplicationRecord {
    /// Opaque application id.
    pub id: String,
    /// Enterprise subject that owns the application.
    pub subject: String,
    /// Applicant display name.
    pub display_name: String,
    /// Optional department selected in the application.
    pub department_id: Option<String>,
    /// Current lifecycle status.
    pub status: ApplicationStatus,
    /// Role granted on approval, if any.
    pub role_id: Option<String>,
    /// Reviewer note; never returned to the applicant.
    pub note: Option<String>,
    /// Monotonic revision.
    pub revision: i64,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct ApplicationListQuery<'a> {
    pub(crate) status: Option<ApplicationStatus>,
    pub(crate) search: &'a str,
    pub(crate) limit: usize,
    pub(crate) offset: usize,
}

pub(crate) type ListedApplication = (ApplicationRecord, Option<OffsetDateTime>);

/// A backend user record.
#[derive(Debug, Clone)]
pub struct UserRecord {
    /// Opaque user id.
    pub id: String,
    /// Enterprise subject this user was derived from.
    pub subject: String,
    /// Display name.
    pub display_name: String,
    /// Optional primary department.
    pub department_id: Option<String>,
    /// Most recent successful login recorded by the server.
    pub last_login_at: Option<OffsetDateTime>,
    /// Account lifecycle (active or disabled).
    pub status: String,
    /// Role ids currently assigned, in insertion order.
    pub role_ids: Vec<String>,
    /// Monotonic revision for role assignment.
    pub revision: i64,
}

/// A role record.
#[derive(Debug, Clone)]
pub struct RoleRecord {
    /// Opaque role id.
    pub id: String,
    /// Display name.
    pub name: String,
    /// Permission set.
    pub permissions: Vec<Permission>,
    /// Monotonic revision for permission replacement.
    pub revision: i64,
    /// Explicit delegation allowlist. Absent for legacy permission-subset behavior.
    pub grantable_role_ids: Option<Vec<String>>,
    /// Explicit allowlist of registered protected RPCs.
    pub allowed_rpcs: Option<Vec<String>>,
}

/// A TOTP binding for one user.
#[derive(Debug, Clone)]
pub struct TotpBinding {
    /// Active base32 secret.
    pub secret: SecretString,
    /// Last verified time step, for replay prevention.
    pub last_step: Option<u64>,
}

impl TotpBinding {
    pub(crate) fn fresh_step(
        &self,
        code: &str,
        now: OffsetDateTime,
        check: Check<'_>,
    ) -> Result<u64, ApiError> {
        check.verify(self.secret.expose_secret(), code, now, self.last_step)
    }
}

/// A login challenge record.
#[derive(Debug, Clone)]
pub struct ChallengeRecord {
    /// Enterprise subject the challenge was issued to.
    pub subject: String,
    /// Login purpose.
    pub purpose: ChallengePurpose,
    /// Whether the user still needs first-time TOTP binding.
    pub binding_required: bool,
    /// Temporary binding secret, once `BeginTotpBinding` runs.
    pub temp_secret: Option<TotpSecret>,
    /// UTC expiry.
    pub expires_at: OffsetDateTime,
}

/// The purpose a login state or challenge was created for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChallengePurpose {
    /// `StartLogin` for the apply flow.
    Apply,
    /// `StartLogin` for the login flow.
    Login,
    /// Enterprise identity re-verification for authenticator replacement.
    ReplaceTotp,
}

/// A short-lived `StartLogin` state record.
#[derive(Debug, Clone)]
pub struct LoginStateRecord {
    /// Login purpose bound to the state.
    pub purpose: ChallengePurpose,
    /// The browser nonce the state was issued to; the callback must present it.
    pub browser_nonce: String,
    /// UTC expiry.
    pub expires_at: OffsetDateTime,
}

/// A short-lived application proof record.
#[derive(Debug, Clone)]
pub struct ProofRecord {
    /// Enterprise subject the proof was issued to.
    pub subject: String,
    /// UTC expiry.
    pub expires_at: OffsetDateTime,
    pub(crate) used_for_apply: bool,
}

impl ProofRecord {
    pub(crate) fn resolve(
        proofs: &mut HashMap<String, Self>,
        token: &str,
        now: OffsetDateTime,
        claim_submission: bool,
    ) -> Option<String> {
        let record = proofs.get_mut(token)?;
        if record.expires_at <= now {
            proofs.remove(token);
            return None;
        }
        if claim_submission && record.used_for_apply {
            return None;
        }
        record.used_for_apply |= claim_submission;
        Some(record.subject.clone())
    }
}

/// An active authenticated session.
#[derive(Debug, Clone)]
pub struct SessionRecord {
    /// The opaque credential token stored in the `HttpOnly` cookie.
    pub token: String,
    /// Public, non-credential session identifier returned to the client.
    pub public_id: String,
    /// Authenticated user id.
    pub user_id: String,
    /// Effective permission snapshot.
    pub permissions: Vec<Permission>,
    /// UTC expiry.
    pub expires_at: OffsetDateTime,
    /// CSRF token bound to this session.
    pub csrf_token: String,
}

/// The outcome of looking up a session credential.
///
/// Distinguishes an expired session from an unknown credential so the transport
/// can emit the contract's `session_expired` (`40102`) versus `unauthenticated`
/// (`40101`) reasons.
#[derive(Debug, Clone)]
pub enum SessionLookup {
    /// The credential is valid and has not expired.
    Active(SessionRecord),
    /// The credential was valid but has expired and was revoked.
    Expired,
    /// The credential is unknown.
    Missing,
}

/// The result of creating a pending application.
#[derive(Debug, Clone)]
pub struct ApplyOutcome {
    /// Application id.
    pub application_id: String,
    /// Application status.
    pub status: ApplicationStatus,
}

/// The result of a review operation.
#[derive(Debug, Clone)]
pub struct ReviewOutcome {
    /// New application status.
    pub status: ApplicationStatus,
    /// Whether a role was assigned in the same operation.
    pub role_assigned: bool,
    /// New revision.
    pub revision: i64,
}

/// The result of an atomic TOTP verification that committed the binding,
/// replay-prevention step, challenge consumption, and a fresh formal session
/// under one critical section (memory) or one database transaction (SQL).
#[derive(Debug, Clone)]
pub struct TotpVerification {
    /// The provisioned user id the challenge resolved to.
    pub user_id: String,
    /// Whether this verification performed the first-time binding.
    pub binding_was_required: bool,
    /// The opaque credential token for the newly issued session.
    pub session_token: String,
    /// The public, non-credential session identifier.
    pub session_id: String,
    /// The CSRF token bound to the new session.
    pub csrf_token: String,
    /// The new session's effective permission snapshot.
    pub permissions: Vec<Permission>,
    /// The new session's UTC expiry.
    pub expires_at: OffsetDateTime,
}

/// The authorization a sensitive write must re-verify inside its critical
/// section (memory lock) or database transaction (SQL): the presenting session
/// is still active, the operator still holds every required permission, and
/// (for role-granting writes) the target role stays inside the operator's
/// current grantable scope.
#[derive(Debug, Clone)]
pub struct WriteAuth<'a> {
    /// The formal session credential that must still be active.
    pub session_token: &'a str,
    /// The authenticated operator user id.
    pub operator_user_id: &'a str,
    /// Permissions the operator must currently hold for this write.
    pub required: &'a [Permission],
}

/// Parameters for atomically validating and consuming a confirmation together
/// with the write it authorizes.
#[derive(Debug, Clone)]
pub struct ConfirmationConsume<'a> {
    /// The single-use token presented by the client.
    pub token: &'a str,
    /// The formal session credential the token must be bound to.
    pub session: &'a str,
    /// The write method (e.g. `iam.assign_role`).
    pub method: &'a str,
    /// The target object id.
    pub target: &'a str,
    /// The canonical change string the client previewed.
    pub change: &'a str,
    /// The revision the change was previewed against.
    pub revision: i64,
}

/// Credentials and clock used together inside a sensitive write.
pub(crate) struct SensitiveWrite<'a> {
    pub(crate) confirmation: Option<ConfirmationConsume<'a>>,
    pub(crate) clock: &'a dyn crate::service::Clock,
    pub(crate) audit: Option<&'a AuditWrite>,
}

impl fmt::Debug for SensitiveWrite<'_> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SensitiveWrite")
            .field("has_confirmation", &self.confirmation.is_some())
            .finish_non_exhaustive()
    }
}

/// A fully validated, transaction-issued confirmation preview.
///
/// The caller's live session, permissions, grantable scope, target revision,
/// and visible diff were all re-read in the same critical section (memory) or
/// database transaction (SQL) that issued the token, so the returned diff can
/// never combine a stale revision with a newer target state.
#[derive(Debug, Clone)]
pub struct PreviewOutcome {
    /// The single-use token bound to the validated change and revision.
    pub confirmation: Confirmation,
    /// The authorized-visible before/after view the client must confirm.
    pub diff: crate::domain::ConfirmationDiff,
}

/// A page of users returned by [`Store::list_users`].
#[derive(Debug, Clone)]
pub struct UserPage {
    /// User records for this page.
    pub users: Vec<UserRecord>,
    /// Opaque cursor for the next page, empty on the last page.
    pub next_token: String,
}

/// A page of roles returned by [`Store::list_roles`].
#[derive(Debug, Clone)]
pub struct RolePage {
    /// Role records for this page.
    pub roles: Vec<RoleRecord>,
    /// Opaque cursor for the next page, empty on the last page.
    pub next_token: String,
}

/// Slices `items` (already sorted) into a page starting at `offset`, returning
/// the page and the next opaque cursor (empty on the last page).
fn paginate<T: Clone>(items: &[T], page_size: usize, offset: usize) -> (Vec<T>, String) {
    if offset >= items.len() {
        return (Vec::new(), String::new());
    }
    let end = (offset + page_size).min(items.len());
    let page = items.get(offset..end).map_or_else(Vec::new, <[T]>::to_vec);
    let next_token = if end < items.len() {
        end.to_string()
    } else {
        String::new()
    };
    (page, next_token)
}

/// Resolves a user's effective permission set from the live role grants without
/// taking the store lock, so authorization can be re-evaluated inside an
/// already-held critical section.
fn permissions_inner(state: &State, user_id: &str) -> Vec<Permission> {
    let mut permissions = Vec::new();
    if let Some(user) = state.users.get(user_id) {
        for role_id in &user.role_ids {
            if let Some(role) = state.roles.get(role_id) {
                for permission in &role.permissions {
                    if !permissions.contains(permission) {
                        permissions.push(*permission);
                    }
                }
            }
        }
    }
    permissions
}

/// Whether `operator_user_id` may grant `role_id`, i.e. the operator currently
/// holds every permission the target role would confer. This prevents a
/// reviewer from escalating a grant beyond their own privileges.
fn grantable_inner(state: &State, operator_user_id: &str, role_id: &str) -> bool {
    let Some(role) = state.roles.get(role_id) else {
        return false;
    };
    let operator_permissions = permissions_inner(state, operator_user_id);
    role.permissions
        .iter()
        .all(|permission| operator_permissions.contains(permission))
        && actor_grant_scope(state, operator_user_id).can_grant(role)
}

fn actor_grant_scope(state: &State, operator: &str) -> ActorScope {
    let role_ids = state
        .users
        .get(operator)
        .map_or(&[][..], |user| user.role_ids.as_slice());
    ActorScope::from_roles(
        role_ids,
        role_ids
            .iter()
            .filter_map(|id| state.roles.get(id)?.grantable_role_ids.as_deref()),
        role_ids
            .iter()
            .filter_map(|id| state.roles.get(id)?.allowed_rpcs.as_deref()),
    )
}

fn quota_rule(state: &State, target: RuleTarget<'_>) -> Result<QuotaRule, ApiError> {
    let rule = match target {
        RuleTarget::Endpoint(endpoint) => state.endpoint_rules.get(&endpoint),
        RuleTarget::User(id) => {
            if !state.users.contains_key(id) {
                return Err(ApiError::new(BusinessCode::NotFound));
            }
            state.personal_rules.get(id)
        }
    };
    Ok(rule.copied().unwrap_or_default())
}

/// Re-verifies a sensitive write's authorization against the live in-memory
/// state, inside the single critical section the write holds: the session must
/// still be active and bound to the operator, and the operator must still hold
/// every required permission. This closes the race between the transport's
/// session/permission resolution and the write itself.
fn check_role_assignment(
    state: &State,
    assignment: RoleAssignment<'_>,
    auth: &WriteAuth<'_>,
) -> Result<(), ApiError> {
    if !state.roles.contains_key(assignment.role_id) {
        return Err(ApiError::new(BusinessCode::NotFound));
    }
    if !grantable_inner(state, auth.operator_user_id, assignment.role_id) {
        return Err(ApiError::new(BusinessCode::PermissionDenied));
    }
    let user = state
        .users
        .get(assignment.user_id)
        .ok_or_else(|| ApiError::new(BusinessCode::NotFound))?;
    if user.revision != assignment.revision {
        return Err(ApiError::new(BusinessCode::RevisionConflict));
    }
    Ok(())
}

fn check_role_permissions(
    state: &State,
    change: RolePermissionsChange<'_>,
    auth: &WriteAuth<'_>,
) -> Result<(), ApiError> {
    let role = state
        .roles
        .get(change.role_id)
        .ok_or_else(|| ApiError::new(BusinessCode::NotFound))?;
    if role.revision != change.revision {
        return Err(ApiError::new(BusinessCode::RevisionConflict));
    }
    actor_grant_scope(state, auth.operator_user_id).check_permission_edit(
        role,
        change,
        &permissions_inner(state, auth.operator_user_id),
    )?;
    if let GrantScopeChange::Limit(ids) = change.grant_scope
        && ids.iter().any(|id| !state.roles.contains_key(id))
    {
        return Err(role_grants::invalid("unknown_role"));
    }
    Ok(())
}

fn read_step_up_policy(state: &State, operation: StepUpAction) -> Result<StepUpPolicy, ApiError> {
    state
        .step_up_policies
        .get(&operation)
        .copied()
        .ok_or_else(|| ApiError::new(BusinessCode::ServiceUnavailable))
}

#[derive(Debug, Default)]
struct MemoryAudit {
    rows: Vec<AuditRow>,
    last_id: i64,
    pruned_through: Option<i64>,
}

impl MemoryAudit {
    fn append(&mut self, audit: &AuditWrite) {
        if self
            .pruned_through
            .is_none_or(|cutoff| audit.retain_from.saturating_sub(cutoff) >= 60)
        {
            self.rows
                .retain(|row| row.event.occurred_at.unix_timestamp() >= audit.retain_from);
            self.pruned_through = Some(audit.retain_from);
        }
        self.last_id = self.last_id.saturating_add(1);
        self.rows.push(AuditRow {
            id: self.last_id,
            event: audit.event.clone(),
        });
    }
}

fn consume_sensitive_write(
    state: &mut State,
    write: SensitiveWrite<'_>,
    now: OffsetDateTime,
) -> Result<(), ApiError> {
    if let Some(confirmation) = write.confirmation {
        state.confirmations.consume(
            confirmation.token,
            confirmation.session,
            confirmation.method,
            confirmation.target,
            confirmation.change,
            confirmation.revision,
            now,
        )?;
    }
    Ok(())
}

fn authorize_inner(
    state: &State,
    auth: &WriteAuth<'_>,
    now: OffsetDateTime,
) -> Result<(), ApiError> {
    let Some(session) = state.sessions.get(auth.session_token) else {
        return Err(ApiError::new(BusinessCode::Unauthenticated));
    };
    if session.expires_at <= now {
        return Err(ApiError::new(BusinessCode::SessionExpired));
    }
    if session.user_id != auth.operator_user_id {
        return Err(ApiError::new(BusinessCode::Unauthenticated));
    }
    let permissions = permissions_inner(state, &session.user_id);
    if !auth
        .required
        .iter()
        .all(|permission| permissions.contains(permission))
    {
        return Err(ApiError::new(BusinessCode::PermissionDenied));
    }
    Ok(())
}

/// The provisioned user id for a subject that has been admitted, or [`None`]
/// otherwise.
///
/// Admission is a provisioned `ACTIVE` user record. A user record is created
/// only when an application is approved (or is seeded for the initial operator
/// accounts), and terminal-state immutability guarantees an approved
/// application can never become rejected, so a rejected subject never has a
/// user record. User existence is therefore the authoritative admission gate
/// for login and TOTP verification.
fn admitted_user_id_inner(state: &State, subject: &str) -> Option<String> {
    state
        .users
        .get(subject)
        .filter(|user| user.status == "ACTIVE")
        .map(|user| user.id.clone())
}

impl Default for MemoryStore {
    fn default() -> Self {
        Self::new()
    }
}

fn ensure_new_subject(state: &State, subject: &str) -> Result<(), ApiError> {
    if state.users.contains_key(subject) || state.users.values().any(|user| user.subject == subject)
    {
        return Err(ApiError::new(BusinessCode::RevisionConflict));
    }
    Ok(())
}

fn provision_user(
    state: &mut State,
    subject: &str,
    display_name: String,
    department_id: Option<String>,
    granted: Option<String>,
) {
    let scoped_role = granted
        .as_ref()
        .and_then(|id| state.roles.get(id))
        .is_some_and(|role| role.allowed_rpcs.is_some());
    let mut user = UserRecord {
        id: subject.to_owned(),
        subject: subject.to_owned(),
        display_name,
        department_id,
        last_login_at: None,
        status: "ACTIVE".to_owned(),
        role_ids: Vec::new(),
        revision: 1,
    };
    if let Some(role) = granted {
        user.role_ids.push(role);
        user.revision += 1;
        if scoped_role && !user.role_ids.iter().any(|id| id == role_grants::ADMIN_ROLE) {
            state
                .sessions
                .retain(|_, session| session.user_id != subject);
        }
    }
    state.users.insert(subject.to_owned(), user);
}

impl MemoryStore {
    /// Creates a store pre-seeded with the v0.1 roles and reviewer/admin users.
    #[must_use]
    pub fn new() -> Self {
        let mut roles = HashMap::new();
        roles.insert(
            "viewer".to_owned(),
            RoleRecord {
                id: "viewer".to_owned(),
                name: "Viewer".to_owned(),
                permissions: vec![Permission::UserRead],
                revision: 1,
                grantable_role_ids: None,
                allowed_rpcs: None,
            },
        );
        roles.insert(
            "reviewer".to_owned(),
            RoleRecord {
                id: "reviewer".to_owned(),
                name: "Reviewer".to_owned(),
                permissions: vec![
                    Permission::AccessReview,
                    Permission::UserRead,
                    Permission::RoleRead,
                    Permission::UserRoleAssign,
                ],
                revision: 1,
                grantable_role_ids: None,
                allowed_rpcs: None,
            },
        );
        roles.insert(
            "admin".to_owned(),
            RoleRecord {
                id: "admin".to_owned(),
                name: "Admin".to_owned(),
                permissions: Permission::all().to_vec(),
                revision: 1,
                grantable_role_ids: None,
                allowed_rpcs: None,
            },
        );

        let mut users = HashMap::new();
        users.insert(
            "admin".to_owned(),
            UserRecord {
                id: "admin".to_owned(),
                subject: "admin".to_owned(),
                display_name: "管理员".to_owned(),
                department_id: None,
                last_login_at: None,
                status: "ACTIVE".to_owned(),
                role_ids: vec!["admin".to_owned()],
                revision: 1,
            },
        );
        users.insert(
            "admin_reviewer".to_owned(),
            UserRecord {
                id: "admin_reviewer".to_owned(),
                subject: "admin_reviewer".to_owned(),
                display_name: "审批人".to_owned(),
                department_id: None,
                last_login_at: None,
                status: "ACTIVE".to_owned(),
                role_ids: vec!["reviewer".to_owned()],
                revision: 1,
            },
        );

        Self {
            inner: Arc::new(Mutex::new(State {
                applications: HashMap::new(),
                submissions: Vec::new(),
                departments: HashMap::new(),
                users,
                roles,
                totp: HashMap::new(),
                challenges: HashMap::new(),
                login_states: HashMap::new(),
                proofs: HashMap::new(),
                sessions: HashMap::new(),
                profile_emails: HashMap::new(),
                confirmations: ConfirmationService::new(),
                audit: MemoryAudit::default(),
                integrations: integration::IntegrationData::default(),
                endpoint_rules: HashMap::new(),
                menu_rules: HashMap::new(),
                default_quota_rule: QuotaRule::default(),
                personal_rules: HashMap::new(),
                step_up_policies: STEP_UP_OPERATIONS
                    .into_iter()
                    .map(|operation| (operation, StepUpPolicy::initial(operation)))
                    .collect(),
            })),
        }
    }

    async fn lock(&self) -> tokio::sync::MutexGuard<'_, State> {
        self.inner.lock().await
    }
}

/// The storage backend wired into the application state.
///
/// `Memory` is the deterministic test/local backend; `Sql` persists the durable
/// domain data (and sessions/confirmations) to PostgreSQL. Every delegate
/// returns a `Result` so a database outage maps to a fail-closed `503` in the
/// transport, except the short-lived login-state and authorization helpers whose
/// non-fallible shape is part of the hot request path.
#[derive(Debug, Clone)]
pub enum Store {
    /// In-process backend.
    Memory(MemoryStore),
    /// PostgreSQL-backed backend.
    Sql(crate::sql_store::SqlStore),
}
impl Store {
    /// Creates the in-memory backend, the explicit test/local store.
    #[must_use]
    pub fn memory() -> Self {
        Self::Memory(MemoryStore::new())
    }

    /// Creates the PostgreSQL-backed backend with the given short-term state
    /// store (memory for tests, Redis for multi-instance deployments).
    #[must_use]
    pub fn sql(short_term: crate::short_term::ShortTermStore) -> Self {
        Self::Sql(crate::sql_store::SqlStore::new(short_term))
    }
}

#[cfg(test)]
mod audit_tests {
    use time::{Duration, OffsetDateTime};

    use super::MemoryAudit;
    use crate::{
        modules::audit::domain::{AuditEvent, AuditWrite},
        proto::admin::v1::{AuditMethod, AuditOutcome},
    };

    #[test]
    fn test_should_prune_memory_audit_without_reusing_event_ids() {
        let first = OffsetDateTime::UNIX_EPOCH + Duration::days(1);
        let mut write = AuditWrite {
            event: AuditEvent {
                monitor_query: None,
                request_id: "test-audit-request".to_owned(),
                actor_user_id: "test-admin".to_owned(),
                method: AuditMethod::SetStepUpPolicy,
                occurred_at: first,
                outcome: AuditOutcome::Succeeded,
                business_code: 200,
            },
            retain_from: (first - Duration::days(1)).unix_timestamp(),
        };
        let mut audit = MemoryAudit::default();
        audit.append(&write);

        write.event.occurred_at += Duration::days(1) + Duration::minutes(1);
        write.retain_from = (write.event.occurred_at - Duration::days(1)).unix_timestamp();
        audit.append(&write);

        assert_eq!(audit.rows.len(), 1);
        assert_eq!(audit.rows.last().map(|row| row.id), Some(2));
    }
}
