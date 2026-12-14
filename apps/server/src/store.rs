//! In-memory persistence for the v0.1 backend.
//!
//! All mutable state is guarded by a single async mutex so read-modify-write
//! sequences (approval with role grant, challenge consumption, confirmation
//! consumption) are atomic. The production PostgreSQL schema lives in
//! `database/migrations`; this store is the deterministic stand-in used by
//! unit and integration tests and local single-instance runs.

use std::{collections::HashMap, fmt, sync::Arc};

use secrecy::{ExposeSecret, SecretString};
use time::OffsetDateTime;
use tokio::sync::Mutex;

use crate::{
    domain::{
        ApiError, BusinessCode, Confirmation, ConfirmationService, Permission, TotpSecret,
        TotpVerifier, VerifyOutcome,
        audit::{AuditQuery, AuditRow, AuditWrite},
        quota::{Endpoint, Quota, QuotaRule, RequestRules, RuleTarget, RuleWithDefault},
        role_grants::{self, ActorScope, GrantScopeChange},
        step_up::{
            RoleAssignment, RolePermissionsChange, STEP_UP_OPERATIONS, StepUpAction, StepUpPolicy,
            StepUpTarget,
        },
    },
    proto::admin::v1::{ApplicationStatus, ReviewDecision},
};

mod departments;
pub(crate) mod integration;
mod menu_rules;
mod profile_email;
pub(crate) mod replacement;
mod user_directory;

/// A shared, cloneable handle to the in-memory store.
#[derive(Debug, Clone)]
pub struct MemoryStore {
    inner: Arc<Mutex<State>>,
}

#[derive(Debug)]
struct State {
    applications: HashMap<String, ApplicationRecord>,
    departments: HashMap<String, crate::proto::admin::v1::DepartmentItem>,
    users: HashMap<String, UserRecord>,
    roles: HashMap<String, RoleRecord>,
    totp: HashMap<String, TotpBinding>,
    challenges: HashMap<String, ChallengeRecord>,
    login_states: HashMap<String, LoginStateRecord>,
    proofs: HashMap<String, ProofRecord>,
    sessions: HashMap<String, SessionRecord>,
    profile_emails: HashMap<String, crate::domain::profile_email::ProfileEmail>,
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
    pub(crate) fn fresh_step(&self, code: &str, now: OffsetDateTime) -> Result<u64, ApiError> {
        match TotpVerifier::verify(self.secret.expose_secret(), code, now) {
            VerifyOutcome::Matched { step } if self.last_step.is_none_or(|last| step > last) => {
                Ok(step)
            }
            _ => Err(ApiError::new(BusinessCode::InvalidTotpCode)),
        }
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
    pub(crate) step_up_token: &'a str,
    pub(crate) clock: &'a dyn crate::service::Clock,
    pub(crate) audit: Option<&'a AuditWrite>,
}

impl fmt::Debug for SensitiveWrite<'_> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SensitiveWrite")
            .field("has_confirmation", &self.confirmation.is_some())
            .field("has_step_up", &!self.step_up_token.is_empty())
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
    target: StepUpTarget<'_>,
    auth: &WriteAuth<'_>,
    write: SensitiveWrite<'_>,
    now: OffsetDateTime,
) -> Result<(), ApiError> {
    if let Some(confirmation) = &write.confirmation {
        state.confirmations.check(
            confirmation.token,
            confirmation.session,
            confirmation.method,
            confirmation.target,
            confirmation.change,
            confirmation.revision,
            now,
        )?;
    }
    let policy = read_step_up_policy(state, target.operation())?;
    if policy.required {
        state
            .confirmations
            .consume(
                write.step_up_token,
                auth.session_token,
                target.operation().grant_method(),
                target.target(),
                &target.grant_change(policy),
                target.revision(),
                now,
            )
            .map_err(|_| ApiError::new(BusinessCode::StepUpRequired))?;
    }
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
    let user = state
        .users
        .entry(subject.to_owned())
        .or_insert_with(|| UserRecord {
            id: subject.to_owned(),
            subject: subject.to_owned(),
            display_name,
            department_id,
            last_login_at: None,
            status: "ACTIVE".to_owned(),
            role_ids: Vec::new(),
            revision: 1,
        });
    if let Some(role) = granted
        && !user.role_ids.contains(&role)
    {
        user.role_ids.push(role);
        user.revision = user.revision.saturating_add(1);
        if scoped_role && !user.role_ids.iter().any(|id| id == role_grants::ADMIN_ROLE) {
            state
                .sessions
                .retain(|_, session| session.user_id != subject);
        }
    }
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

    /// Records a pending application, or returns the existing pending record.
    ///
    /// # Errors
    ///
    /// Returns an internal error if the RNG fails.
    pub(crate) async fn apply(
        &self,
        subject: &str,
        display_name: &str,
        department_id: Option<&str>,
    ) -> Result<ApplyOutcome, crate::domain::ApiError> {
        let mut state = self.lock().await;
        if let Some(existing) = state
            .applications
            .values()
            .find(|app| app.subject == subject && app.status == ApplicationStatus::Pending)
        {
            return Ok(ApplyOutcome {
                application_id: existing.id.clone(),
                status: existing.status,
            });
        }
        if department_id.is_some_and(|id| !state.departments.contains_key(id)) {
            return Err(crate::service::departments::invalid(
                "departmentId",
                "unknown",
            ));
        }
        let id = crate::domain::totp::random_hex(16)?;
        let application = ApplicationRecord {
            id: id.clone(),
            subject: subject.to_owned(),
            display_name: display_name.to_owned(),
            department_id: department_id.map(str::to_owned),
            status: ApplicationStatus::Pending,
            role_id: None,
            note: None,
            revision: 1,
        };
        state.applications.insert(id.clone(), application);
        Ok(ApplyOutcome {
            application_id: id,
            status: ApplicationStatus::Pending,
        })
    }

    /// Looks up an application by id.
    pub async fn application_by_id(&self, id: &str) -> Option<ApplicationRecord> {
        self.lock().await.applications.get(id).cloned()
    }

    /// Looks up the application owned by a subject.
    pub async fn application_by_subject(&self, subject: &str) -> Option<ApplicationRecord> {
        self.lock()
            .await
            .applications
            .values()
            .find(|app| app.subject == subject)
            .cloned()
    }

    /// Applies a review decision with optimistic concurrency and, when a
    /// confirmation is required, atomically validates and consumes the token.
    ///
    /// A review is only valid from the `PENDING` state: once an application has
    /// been approved or rejected its lifecycle is terminal, and a second
    /// decision would leave the provisioned user, binding, and sessions out of
    /// step with the rejected status. The operator's grantable scope is
    /// re-checked inside the lock so a privilege change between preview and
    /// commit cannot escalate a grant.
    ///
    /// # Errors
    ///
    /// Returns `not_found` when the application is missing, `revision_conflict`
    /// when the expected revision does not match or the application has already
    /// reached a terminal state, and `permission_denied` when a granted role is
    /// outside the operator's current permissions. When a confirmation is
    /// supplied it may also return `confirmation_required`.
    #[allow(
        clippy::too_many_arguments,
        reason = "review mirrors the proto RPC signature with confirmation binding"
    )]
    pub async fn review(
        &self,
        application_id: &str,
        decision: ReviewDecision,
        role_id: Option<&str>,
        note: Option<&str>,
        expected_revision: i64,
        auth: &WriteAuth<'_>,
        confirmation: Option<ConfirmationConsume<'_>>,
        now: OffsetDateTime,
    ) -> Result<ReviewOutcome, ApiError> {
        let mut state = self.lock().await;
        authorize_inner(&state, auth, now)?;
        let status = match decision {
            ReviewDecision::Approve => ApplicationStatus::Approved,
            ReviewDecision::Reject => ApplicationStatus::Rejected,
            ReviewDecision::Unspecified => {
                return Err(ApiError::new(BusinessCode::InvalidField));
            }
        };

        // Validate the target, lifecycle, and revision before consuming any
        // confirmation, so a conflict or missing resource never burns the
        // single-use token.
        let Some(application) = state.applications.get(application_id) else {
            return Err(ApiError::new(BusinessCode::NotFound));
        };
        if application.status != ApplicationStatus::Pending {
            return Err(ApiError::new(BusinessCode::RevisionConflict));
        }
        if application.revision != expected_revision {
            return Err(ApiError::new(BusinessCode::RevisionConflict));
        }

        if let Some(confirmation) = confirmation {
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

        // A role granted on approval must exist and stay inside the operator's
        // grantable scope (re-checked here against live permissions).
        let role_assigned = if decision == ReviewDecision::Approve {
            if let Some(role) = role_id {
                if !state.roles.contains_key(role) {
                    return Err(ApiError::new(BusinessCode::NotFound));
                }
                if !grantable_inner(&state, auth.operator_user_id, role) {
                    return Err(ApiError::new(BusinessCode::PermissionDenied));
                }
                true
            } else {
                false
            }
        } else {
            false
        };

        let (subject, display_name, department_id, granted, revision) = {
            let application = state
                .applications
                .get_mut(application_id)
                .ok_or_else(|| ApiError::new(BusinessCode::NotFound))?;
            application.status = status;
            application.note = note.map(str::to_owned);
            application.revision = application.revision.saturating_add(1);
            if role_assigned {
                application.role_id = role_id.map(str::to_owned);
            }
            (
                application.subject.clone(),
                application.display_name.clone(),
                application.department_id.clone(),
                application.role_id.clone(),
                application.revision,
            )
        };

        if decision == ReviewDecision::Approve {
            provision_user(
                &mut state,
                &subject,
                display_name,
                department_id,
                granted.filter(|_| role_assigned),
            );
        }

        Ok(ReviewOutcome {
            status,
            role_assigned,
            revision,
        })
    }

    /// Lists users, ordered by id, returning the requested page.
    ///
    /// `offset` is the opaque cursor decoded by the service layer; `page_size`
    /// is already bounded to server policy.
    pub async fn list_users(&self, page_size: usize, offset: usize) -> UserPage {
        let state = self.lock().await;
        let mut users: Vec<UserRecord> = state.users.values().cloned().collect();
        users.sort_by(|a, b| a.id.cmp(&b.id));
        let (users, next_token) = paginate(&users, page_size, offset);
        UserPage { users, next_token }
    }

    /// Lists roles, ordered by id, returning the requested page.
    pub async fn list_roles(&self, page_size: usize, offset: usize) -> RolePage {
        let state = self.lock().await;
        let mut roles: Vec<RoleRecord> = state.roles.values().cloned().collect();
        roles.sort_by(|a, b| a.id.cmp(&b.id));
        let (roles, next_token) = paginate(&roles, page_size, offset);
        RolePage { roles, next_token }
    }

    /// Returns the role with the given id.
    pub async fn role(&self, id: &str) -> Option<RoleRecord> {
        self.lock().await.roles.get(id).cloned()
    }

    /// Re-reads the live session, operator permissions, target revision, and
    /// current permission set, then issues a confirmation token under one lock.
    ///
    /// # Errors
    ///
    /// Returns `unauthenticated`, `permission_denied`, `not_found`,
    /// `revision_conflict`, or `service_unavailable`.
    pub(crate) async fn preview_set_role_permissions(
        &self,
        change: RolePermissionsChange<'_>,
        auth: &WriteAuth<'_>,
        expires_at: OffsetDateTime,
        now: OffsetDateTime,
    ) -> Result<PreviewOutcome, ApiError> {
        let mut state = self.lock().await;
        authorize_inner(&state, auth, now)?;
        check_role_permissions(&state, change, auth)?;
        let role = state
            .roles
            .get(change.role_id)
            .ok_or_else(|| ApiError::new(BusinessCode::NotFound))?;
        let diff = role_grants::permission_diff(role, change);
        let confirmation = state.confirmations.issue(
            auth.session_token,
            "iam.set_role_permissions",
            change.role_id,
            &change.change(),
            change.revision,
            expires_at,
        )?;
        Ok(PreviewOutcome { confirmation, diff })
    }

    /// Re-reads the live session, operator permissions, grantable role scope,
    /// target user revision, and current roles, then issues a confirmation
    /// token under one lock.
    ///
    /// # Errors
    ///
    /// Returns `unauthenticated`, `permission_denied`, `not_found`,
    /// `revision_conflict`, or `service_unavailable`.
    #[allow(
        clippy::too_many_arguments,
        reason = "the preview binds the session, method, target, change, and revision"
    )]
    pub async fn preview_assign_role(
        &self,
        user_id: &str,
        role_id: &str,
        expected_revision: i64,
        auth: &WriteAuth<'_>,
        method: &str,
        change: &str,
        expires_at: OffsetDateTime,
        now: OffsetDateTime,
    ) -> Result<PreviewOutcome, ApiError> {
        let mut state = self.lock().await;
        authorize_inner(&state, auth, now)?;
        if !state.roles.contains_key(role_id) {
            return Err(ApiError::new(BusinessCode::NotFound));
        }
        if !grantable_inner(&state, auth.operator_user_id, role_id) {
            return Err(ApiError::new(BusinessCode::PermissionDenied));
        }
        let Some(user) = state.users.get(user_id).cloned() else {
            return Err(ApiError::new(BusinessCode::NotFound));
        };
        if user.revision != expected_revision {
            return Err(ApiError::new(BusinessCode::RevisionConflict));
        }
        let mut after_roles = user.role_ids.clone();
        if !after_roles.iter().any(|role| role == role_id) {
            after_roles.push(role_id.to_owned());
        }
        let confirmation = state.confirmations.issue(
            auth.session_token,
            method,
            user_id,
            change,
            expected_revision,
            expires_at,
        )?;
        Ok(PreviewOutcome {
            confirmation,
            diff: crate::domain::ConfirmationDiff {
                target: user_id.to_owned(),
                before: serde_json::json!({ "roleIds": user.role_ids }),
                after: serde_json::json!({ "roleIds": after_roles }),
            },
        })
    }

    /// Re-reads the live session, operator permissions, grantable role scope,
    /// target application lifecycle/revision, and visible before/after view,
    /// then issues a confirmation token under one lock.
    ///
    /// # Errors
    ///
    /// Returns `unauthenticated`, `permission_denied`, `not_found`,
    /// `revision_conflict`, or `service_unavailable`.
    #[allow(
        clippy::too_many_arguments,
        reason = "the preview binds the session, method, target, change, and revision"
    )]
    pub async fn preview_review(
        &self,
        application_id: &str,
        decision: ReviewDecision,
        role_id: Option<&str>,
        expected_revision: i64,
        auth: &WriteAuth<'_>,
        method: &str,
        change: &str,
        expires_at: OffsetDateTime,
        now: OffsetDateTime,
    ) -> Result<PreviewOutcome, ApiError> {
        let mut state = self.lock().await;
        authorize_inner(&state, auth, now)?;
        let status = match decision {
            ReviewDecision::Approve => ApplicationStatus::Approved,
            ReviewDecision::Reject => ApplicationStatus::Rejected,
            ReviewDecision::Unspecified => {
                return Err(ApiError::new(BusinessCode::InvalidField));
            }
        };
        let Some(application) = state.applications.get(application_id).cloned() else {
            return Err(ApiError::new(BusinessCode::NotFound));
        };
        if application.status != ApplicationStatus::Pending {
            return Err(ApiError::new(BusinessCode::RevisionConflict));
        }
        if application.revision != expected_revision {
            return Err(ApiError::new(BusinessCode::RevisionConflict));
        }
        if decision == ReviewDecision::Approve
            && let Some(role_id) = role_id
        {
            if !state.roles.contains_key(role_id) {
                return Err(ApiError::new(BusinessCode::NotFound));
            }
            if !grantable_inner(&state, auth.operator_user_id, role_id) {
                return Err(ApiError::new(BusinessCode::PermissionDenied));
            }
        }
        let confirmation = state.confirmations.issue(
            auth.session_token,
            method,
            application_id,
            change,
            expected_revision,
            expires_at,
        )?;
        Ok(PreviewOutcome {
            confirmation,
            diff: crate::domain::ConfirmationDiff {
                target: application_id.to_owned(),
                before: serde_json::json!({
                    "status": application.status.as_str_name(),
                    "roleId": application.role_id,
                }),
                after: serde_json::json!({
                    "status": status.as_str_name(),
                    "roleId": if decision == ReviewDecision::Approve { role_id } else { None },
                }),
            },
        })
    }

    /// Replaces a role's permission set with optimistic concurrency, atomically
    /// validating and consuming a confirmation when one is required.
    ///
    /// # Errors
    ///
    /// Returns `not_found`, `revision_conflict`, or `confirmation_required`.
    pub(crate) async fn set_role_permissions(
        &self,
        change: RolePermissionsChange<'_>,
        auth: &WriteAuth<'_>,
        write: SensitiveWrite<'_>,
    ) -> Result<RoleRecord, ApiError> {
        let mut state = self.lock().await;
        let now = write.clock.now_utc();
        let audit = write.audit;
        authorize_inner(&state, auth, now)?;
        check_role_permissions(&state, change, auth)?;
        consume_sensitive_write(
            &mut state,
            StepUpTarget::SetRolePermissions(change),
            auth,
            write,
            now,
        )?;
        let role = state
            .roles
            .get_mut(change.role_id)
            .ok_or_else(|| ApiError::new(BusinessCode::NotFound))?;
        role.permissions = change.permissions.to_vec();
        if !matches!(change.grant_scope, GrantScopeChange::Preserve) {
            role.grantable_role_ids = change.grant_scope.resolve(None).map(<[String]>::to_vec);
        }
        let rpc_changed = change.rpc_scope.changes(role.allowed_rpcs.as_deref());
        if rpc_changed {
            role.allowed_rpcs = change.rpc_scope.resolve(None).map(<[String]>::to_vec);
        }
        role.revision = role.revision.saturating_add(1);
        let result = role.clone();
        if rpc_changed {
            let users = &state.users;
            let invalid = state
                .sessions
                .iter()
                .filter_map(|(token, session)| {
                    users
                        .get(&session.user_id)
                        .filter(|user| {
                            user.role_ids.iter().any(|id| id == change.role_id)
                                && !user.role_ids.iter().any(|id| id == role_grants::ADMIN_ROLE)
                        })
                        .map(|_| token.clone())
                })
                .collect::<Vec<_>>();
            for token in invalid {
                state.sessions.remove(&token);
            }
        }
        if let Some(event) = audit {
            state.audit.append(event);
        }
        Ok(result)
    }

    /// Returns the user with the given id.
    pub async fn user(&self, id: &str) -> Option<UserRecord> {
        self.lock().await.users.get(id).cloned()
    }

    /// Adds a role to a user, preserving existing roles, atomically validating
    /// and consuming a confirmation when one is required.
    ///
    /// The target role must stay inside the operator's grantable scope, which is
    /// re-checked here against live permissions so a privilege change between
    /// preview and commit cannot escalate the grant.
    ///
    /// # Errors
    ///
    /// Returns `not_found` for an unknown user or role, `revision_conflict` on
    /// a revision mismatch, `permission_denied` when the target role is outside
    /// the operator's permissions, or `confirmation_required`.
    pub(crate) async fn assign_role(
        &self,
        assignment: RoleAssignment<'_>,
        auth: &WriteAuth<'_>,
        write: SensitiveWrite<'_>,
    ) -> Result<UserRecord, ApiError> {
        let mut state = self.lock().await;
        let now = write.clock.now_utc();
        let audit = write.audit;
        authorize_inner(&state, auth, now)?;
        check_role_assignment(&state, assignment, auth)?;
        consume_sensitive_write(
            &mut state,
            StepUpTarget::AssignRole(assignment),
            auth,
            write,
            now,
        )?;
        let role_has_rpc_scope = state
            .roles
            .get(assignment.role_id)
            .is_some_and(|role| role.allowed_rpcs.is_some());
        let user = state
            .users
            .get_mut(assignment.user_id)
            .ok_or_else(|| ApiError::new(BusinessCode::NotFound))?;
        let new_assignment = !user.role_ids.iter().any(|role| role == assignment.role_id);
        if new_assignment {
            user.role_ids.push(assignment.role_id.to_owned());
            user.revision = user.revision.saturating_add(1);
        }
        let result = user.clone();
        if new_assignment
            && role_has_rpc_scope
            && !result
                .role_ids
                .iter()
                .any(|id| id == role_grants::ADMIN_ROLE)
        {
            state
                .sessions
                .retain(|_, session| session.user_id != assignment.user_id);
        }
        if let Some(event) = audit {
            state.audit.append(event);
        }
        Ok(result)
    }

    async fn list_step_up_policies(
        &self,
        auth: &WriteAuth<'_>,
        clock: &dyn crate::service::Clock,
    ) -> Result<Vec<StepUpPolicy>, ApiError> {
        let state = self.lock().await;
        authorize_inner(&state, auth, clock.now_utc())?;
        STEP_UP_OPERATIONS
            .into_iter()
            .map(|operation| read_step_up_policy(&state, operation))
            .collect()
    }

    async fn set_step_up_policy(
        &self,
        mut requested: StepUpPolicy,
        auth: &WriteAuth<'_>,
        clock: &dyn crate::service::Clock,
        audit: Option<&AuditWrite>,
    ) -> Result<StepUpPolicy, ApiError> {
        let mut state = self.lock().await;
        authorize_inner(&state, auth, clock.now_utc())?;
        let current = read_step_up_policy(&state, requested.operation)?;
        requested.revision = current.next_revision(requested.revision)?;
        state
            .step_up_policies
            .insert(requested.operation, requested);
        if let Some(event) = audit {
            state.audit.append(event);
        }
        Ok(requested)
    }

    async fn verify_step_up(
        &self,
        target: StepUpTarget<'_>,
        auth: &WriteAuth<'_>,
        code: &str,
        clock: &dyn crate::service::Clock,
    ) -> Result<Confirmation, ApiError> {
        let mut state = self.lock().await;
        let now = clock.now_utc();
        authorize_inner(&state, auth, now)?;
        match target {
            StepUpTarget::AssignRole(assignment) => {
                check_role_assignment(&state, assignment, auth)?;
            }
            StepUpTarget::SetRolePermissions(change) => {
                check_role_permissions(&state, change, auth)?;
            }
            StepUpTarget::IntegrationConfig(change) => {
                change.next_revision(
                    state
                        .integrations
                        .configs
                        .get(&change.provider)
                        .map_or(0, |config| config.revision),
                )?;
            }
        }
        let policy = read_step_up_policy(&state, target.operation())?;
        policy.verify_enabled()?;
        let step = state
            .totp
            .get(auth.operator_user_id)
            .ok_or_else(|| ApiError::new(BusinessCode::InvalidTotpCode))?
            .fresh_step(code, now)?;
        state.confirmations.prune(now);
        let grant = state.confirmations.issue(
            auth.session_token,
            target.operation().grant_method(),
            target.target(),
            &target.grant_change(policy),
            target.revision(),
            now + time::Duration::seconds(i64::from(policy.ttl_seconds)),
        )?;
        if let Some(binding) = state.totp.get_mut(auth.operator_user_id) {
            binding.last_step = Some(step);
        }
        Ok(grant)
    }

    /// Returns the active TOTP binding for a user, if any.
    pub async fn totp_binding(&self, user_id: &str) -> Option<TotpBinding> {
        self.lock().await.totp.get(user_id).cloned()
    }

    /// Resolves a user's current effective permission set from its live role
    /// grants, so authorization never relies on a stale login snapshot.
    pub async fn permissions_for_user(&self, user_id: &str) -> Vec<Permission> {
        let state = self.lock().await;
        permissions_inner(&state, user_id)
    }

    /// The provisioned user id for a subject that has been admitted.
    ///
    /// This is the admission gate for login and TOTP verification: it returns
    /// [`None`] for a subject with no provisioned `ACTIVE` user record, which is
    /// exactly the set of subjects never approved (or currently rejected).
    pub async fn admitted_user_id(&self, subject: &str) -> Option<String> {
        let state = self.lock().await;
        admitted_user_id_inner(&state, subject)
    }

    /// Returns or creates the temporary binding secret for a valid, unbound
    /// challenge.
    ///
    /// The get-or-create is performed under a single lock so concurrent
    /// `BeginTotpBinding` calls for the same challenge return the same secret.
    ///
    /// # Errors
    ///
    /// Returns an internal error if the RNG fails.
    pub async fn get_or_create_temp_secret(
        &self,
        challenge: &str,
        now: OffsetDateTime,
    ) -> Result<Option<TotpSecret>, ApiError> {
        let mut state = self.lock().await;
        let Some(challenge) = state.challenges.get_mut(challenge) else {
            return Ok(None);
        };
        if challenge.expires_at <= now || !challenge.binding_required {
            return Ok(None);
        }
        if let Some(secret) = challenge.temp_secret.as_ref() {
            return Ok(Some(secret.clone()));
        }
        let secret = TotpSecret::generate(&challenge.subject)?;
        challenge.temp_secret = Some(secret.clone());
        Ok(Some(secret))
    }

    /// Atomically verifies a TOTP code and commits the first-binding activation,
    /// replay-prevention step, challenge consumption, and a fresh formal session
    /// under one lock.
    ///
    /// The admission re-check, secret selection, time-step comparison, challenge
    /// consumption, binding write, and session creation all happen inside a
    /// single critical section, so two first-binding challenges cannot overwrite
    /// each other, the same time step cannot be replayed across concurrent
    /// verifications, and a failure can never leave a consumed challenge without
    /// its session.
    ///
    /// # Errors
    ///
    /// Returns `challenge_expired`, `application_not_approved`,
    /// `invalid_totp_code`, or `internal_error` (RNG failure).
    pub async fn verify_totp(
        &self,
        challenge: &str,
        code: &str,
        now: OffsetDateTime,
        session_expires_at: OffsetDateTime,
        _request_id: &str,
    ) -> Result<TotpVerification, ApiError> {
        let mut state = self.lock().await;
        let challenge_record = state
            .challenges
            .get(challenge)
            .cloned()
            .ok_or_else(|| ApiError::new(BusinessCode::ChallengeExpired))?;
        if challenge_record.expires_at <= now {
            state.challenges.remove(challenge);
            return Err(ApiError::new(BusinessCode::ChallengeExpired));
        }
        if challenge_record.purpose != ChallengePurpose::Login {
            return Err(ApiError::new(BusinessCode::ChallengeExpired));
        }
        let user_id = admitted_user_id_inner(&state, &challenge_record.subject)
            .ok_or_else(|| ApiError::new(BusinessCode::ApplicationNotApproved))?;

        // Verify against the temporary (first binding) or active secret.
        let (step, activate) = if challenge_record.binding_required {
            let secret = challenge_record
                .temp_secret
                .as_ref()
                .ok_or_else(|| ApiError::new(BusinessCode::ChallengeExpired))?;
            match TotpVerifier::verify(secret.secret(), code, now) {
                VerifyOutcome::Matched { step } => (step, Some(secret.clone())),
                VerifyOutcome::Rejected => {
                    return Err(ApiError::new(BusinessCode::InvalidTotpCode));
                }
            }
        } else {
            let binding = state
                .totp
                .get(&user_id)
                .ok_or_else(|| ApiError::new(BusinessCode::ChallengeExpired))?;
            (binding.fresh_step(code, now)?, None)
        };

        // Re-check first-binding admission: a concurrent first binding may have
        // already activated this user, in which case this challenge must not
        // overwrite it.
        if challenge_record.binding_required && state.totp.contains_key(&user_id) {
            return Err(ApiError::new(BusinessCode::ChallengeExpired));
        }

        if let Some(secret) = activate {
            state.totp.insert(
                user_id.clone(),
                TotpBinding {
                    secret: SecretString::from(secret.secret().to_owned()),
                    last_step: Some(step),
                },
            );
        } else if let Some(binding) = state.totp.get_mut(&user_id) {
            binding.last_step = Some(step);
        }
        state.challenges.remove(challenge);

        // Issue the session within the same critical section so verification and
        // session creation cannot diverge.
        let session_token = crate::domain::totp::random_hex(32)?;
        let public_id = crate::domain::totp::random_hex(16)?;
        let csrf_token = crate::domain::totp::random_hex(16)?;
        let permissions = permissions_inner(&state, &user_id);
        if let Some(user) = state.users.get_mut(&user_id) {
            user.last_login_at = Some(now);
        }
        state.sessions.insert(
            session_token.clone(),
            SessionRecord {
                token: session_token.clone(),
                public_id: public_id.clone(),
                user_id: user_id.clone(),
                permissions: permissions.clone(),
                expires_at: session_expires_at,
                csrf_token: csrf_token.clone(),
            },
        );

        Ok(TotpVerification {
            user_id,
            binding_was_required: challenge_record.binding_required,
            session_token,
            session_id: public_id,
            csrf_token,
            permissions,
            expires_at: session_expires_at,
        })
    }

    /// Creates a login state and returns its token.
    ///
    /// # Errors
    ///
    /// Returns an internal error if the RNG fails.
    pub async fn create_login_state(
        &self,
        purpose: ChallengePurpose,
        browser_nonce: &str,
        expires_at: OffsetDateTime,
    ) -> Result<String, ApiError> {
        let token = crate::domain::totp::random_hex(16)?;
        let mut state = self.lock().await;
        state.login_states.insert(
            token.clone(),
            LoginStateRecord {
                purpose,
                browser_nonce: browser_nonce.to_owned(),
                expires_at,
            },
        );
        Ok(token)
    }

    /// Consumes a login state bound to `browser_nonce`, returning its purpose.
    ///
    /// Returns [`None`] when the state is unknown, expired, or the presenting
    /// browser does not match the one that started the login.
    pub async fn consume_login_state(
        &self,
        token: &str,
        browser_nonce: &str,
        now: OffsetDateTime,
    ) -> Option<ChallengePurpose> {
        let mut state = self.lock().await;
        let record = state.login_states.get(token)?;
        if record.expires_at <= now || record.browser_nonce != browser_nonce {
            state.login_states.remove(token);
            return None;
        }
        let purpose = record.purpose;
        state.login_states.remove(token);
        Some(purpose)
    }

    /// Creates an application proof and returns its token.
    ///
    /// # Errors
    ///
    /// Returns an internal error if the RNG fails.
    pub async fn create_proof(
        &self,
        subject: &str,
        expires_at: OffsetDateTime,
    ) -> Result<String, crate::domain::ApiError> {
        let token = crate::domain::totp::random_hex(16)?;
        let mut state = self.lock().await;
        state.proofs.insert(
            token.clone(),
            ProofRecord {
                subject: subject.to_owned(),
                expires_at,
                used_for_apply: false,
            },
        );
        Ok(token)
    }

    /// Reads the proof's subject until expiry, including after submission.
    pub async fn lookup_proof(&self, token: &str, now: OffsetDateTime) -> Option<String> {
        ProofRecord::resolve(&mut self.lock().await.proofs, token, now, false)
    }

    /// Claims the proof's single submission, retaining the subject for lookups.
    pub async fn consume_proof(&self, token: &str, now: OffsetDateTime) -> Option<String> {
        ProofRecord::resolve(&mut self.lock().await.proofs, token, now, true)
    }

    /// Creates a login challenge and returns its token.
    ///
    /// # Errors
    ///
    /// Returns an internal error if the RNG fails.
    pub async fn create_challenge(
        &self,
        subject: &str,
        purpose: ChallengePurpose,
        binding_required: bool,
        expires_at: OffsetDateTime,
    ) -> Result<String, crate::domain::ApiError> {
        let token = crate::domain::totp::random_hex(16)?;
        let mut state = self.lock().await;
        state.challenges.insert(
            token.clone(),
            ChallengeRecord {
                subject: subject.to_owned(),
                purpose,
                binding_required,
                temp_secret: None,
                expires_at,
            },
        );
        Ok(token)
    }

    /// Creates a session and returns its credential token, public id, and CSRF token.
    ///
    /// # Errors
    ///
    /// Returns an internal error if the RNG fails.
    pub async fn create_session(
        &self,
        user_id: &str,
        permissions: Vec<Permission>,
        expires_at: OffsetDateTime,
    ) -> Result<(String, String, String), crate::domain::ApiError> {
        let token = crate::domain::totp::random_hex(32)?;
        let public_id = crate::domain::totp::random_hex(16)?;
        let csrf_token = crate::domain::totp::random_hex(16)?;
        let mut state = self.lock().await;
        state.sessions.insert(
            token.clone(),
            SessionRecord {
                token: token.clone(),
                public_id: public_id.clone(),
                user_id: user_id.to_owned(),
                permissions,
                expires_at,
                csrf_token: csrf_token.clone(),
            },
        );
        Ok((token, public_id, csrf_token))
    }

    /// Reads an active session by its credential token, checking expiry.
    pub async fn session(&self, token: &str, now: OffsetDateTime) -> Option<SessionRecord> {
        match self.lookup_session(token, now).await {
            SessionLookup::Active(session) => Some(session),
            SessionLookup::Expired | SessionLookup::Missing => None,
        }
    }

    /// Looks up a session credential, distinguishing expired from unknown.
    pub async fn lookup_session(&self, token: &str, now: OffsetDateTime) -> SessionLookup {
        let mut state = self.lock().await;
        let Some(session) = state.sessions.get(token) else {
            return SessionLookup::Missing;
        };
        if session.expires_at <= now {
            state.sessions.remove(token);
            return SessionLookup::Expired;
        }
        SessionLookup::Active(session.clone())
    }

    /// Revokes a session by its credential token.
    pub async fn revoke_session(&self, token: &str) {
        self.lock().await.sessions.remove(token);
    }

    /// Issues a confirmation token bound to the issuing session.
    ///
    /// # Errors
    ///
    /// Returns an internal error if the RNG fails.
    pub async fn issue_confirmation(
        &self,
        session: &str,
        method: &str,
        target: &str,
        change: &str,
        revision: i64,
        expires_at: OffsetDateTime,
    ) -> Result<Confirmation, ApiError> {
        let mut state = self.lock().await;
        state
            .confirmations
            .issue(session, method, target, change, revision, expires_at)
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

#[allow(
    clippy::missing_errors_doc,
    reason = "delegates forward each backend's own documented errors; the enum adds no new error \
              cases"
)]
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

    /// Records a pending application, or returns the existing pending record.
    pub(crate) async fn apply(
        &self,
        subject: &str,
        display_name: &str,
        department_id: Option<&str>,
    ) -> Result<ApplyOutcome, ApiError> {
        match self {
            Self::Memory(store) => store.apply(subject, display_name, department_id).await,
            Self::Sql(store) => store.apply(subject, display_name, department_id).await,
        }
    }

    /// Looks up an application by id.
    pub async fn application_by_id(&self, id: &str) -> Result<Option<ApplicationRecord>, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.application_by_id(id).await),
            Self::Sql(store) => store.application_by_id(id).await,
        }
    }

    pub(crate) async fn list_applications(
        &self,
        query: ApplicationListQuery<'_>,
    ) -> Result<Vec<ListedApplication>, ApiError> {
        match self {
            Self::Memory(store) => {
                let state = store.lock().await;
                let mut applications = state
                    .applications
                    .values()
                    .filter(|app| {
                        query.status.is_none_or(|status| status == app.status)
                            && (app.display_name.to_lowercase().contains(query.search)
                                || app.id.to_ascii_lowercase().contains(query.search))
                    })
                    .collect::<Vec<_>>();
                applications.sort_unstable_by(|left, right| right.id.cmp(&left.id));
                Ok(applications
                    .into_iter()
                    .skip(query.offset)
                    .take(query.limit)
                    .map(|application| (application.clone(), None))
                    .collect())
            }
            Self::Sql(store) => store.list_applications(query).await,
        }
    }

    /// Looks up the most recent application owned by a subject.
    pub async fn application_by_subject(
        &self,
        subject: &str,
    ) -> Result<Option<ApplicationRecord>, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.application_by_subject(subject).await),
            Self::Sql(store) => store.application_by_subject(subject).await,
        }
    }

    /// Applies a review decision.
    #[allow(
        clippy::too_many_arguments,
        reason = "review mirrors the proto RPC signature with confirmation binding"
    )]
    pub async fn review(
        &self,
        application_id: &str,
        decision: ReviewDecision,
        role_id: Option<&str>,
        note: Option<&str>,
        expected_revision: i64,
        auth: &WriteAuth<'_>,
        confirmation: Option<ConfirmationConsume<'_>>,
        now: OffsetDateTime,
    ) -> Result<ReviewOutcome, ApiError> {
        match self {
            Self::Memory(store) => {
                store
                    .review(
                        application_id,
                        decision,
                        role_id,
                        note,
                        expected_revision,
                        auth,
                        confirmation,
                        now,
                    )
                    .await
            }
            Self::Sql(store) => {
                store
                    .review(
                        application_id,
                        decision,
                        role_id,
                        note,
                        expected_revision,
                        auth,
                        confirmation,
                        now,
                    )
                    .await
            }
        }
    }

    /// Lists users, ordered by id.
    pub async fn list_users(&self, page_size: usize, offset: usize) -> Result<UserPage, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.list_users(page_size, offset).await),
            Self::Sql(store) => store.list_users(page_size, offset).await,
        }
    }

    /// Lists roles, ordered by id.
    pub async fn list_roles(&self, page_size: usize, offset: usize) -> Result<RolePage, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.list_roles(page_size, offset).await),
            Self::Sql(store) => store.list_roles(page_size, offset).await,
        }
    }

    /// Returns the role with the given id.
    pub async fn role(&self, id: &str) -> Result<Option<RoleRecord>, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.role(id).await),
            Self::Sql(store) => store.role(id).await,
        }
    }

    /// Re-reads the live authorization and target revision, then issues a
    /// confirmation token in the same backend transaction.
    pub(crate) async fn preview_set_role_permissions(
        &self,
        change: RolePermissionsChange<'_>,
        auth: &WriteAuth<'_>,
        expires_at: OffsetDateTime,
        now: OffsetDateTime,
    ) -> Result<PreviewOutcome, ApiError> {
        match self {
            Self::Memory(store) => {
                store
                    .preview_set_role_permissions(change, auth, expires_at, now)
                    .await
            }
            Self::Sql(store) => {
                store
                    .preview_set_role_permissions(change, auth, expires_at, now)
                    .await
            }
        }
    }

    /// Re-reads the live authorization, grantable scope, and target revision,
    /// then issues a confirmation token in the same backend transaction.
    #[allow(
        clippy::too_many_arguments,
        reason = "the preview binds the session, method, target, change, and revision"
    )]
    pub async fn preview_assign_role(
        &self,
        user_id: &str,
        role_id: &str,
        expected_revision: i64,
        auth: &WriteAuth<'_>,
        method: &str,
        change: &str,
        expires_at: OffsetDateTime,
        now: OffsetDateTime,
    ) -> Result<PreviewOutcome, ApiError> {
        match self {
            Self::Memory(store) => {
                store
                    .preview_assign_role(
                        user_id,
                        role_id,
                        expected_revision,
                        auth,
                        method,
                        change,
                        expires_at,
                        now,
                    )
                    .await
            }
            Self::Sql(store) => {
                store
                    .preview_assign_role(
                        user_id,
                        role_id,
                        expected_revision,
                        auth,
                        method,
                        change,
                        expires_at,
                        now,
                    )
                    .await
            }
        }
    }

    /// Re-reads the live authorization, grantable scope, and target lifecycle,
    /// then issues a confirmation token in the same backend transaction.
    #[allow(
        clippy::too_many_arguments,
        reason = "the preview binds the session, method, target, change, and revision"
    )]
    pub async fn preview_review(
        &self,
        application_id: &str,
        decision: ReviewDecision,
        role_id: Option<&str>,
        expected_revision: i64,
        auth: &WriteAuth<'_>,
        method: &str,
        change: &str,
        expires_at: OffsetDateTime,
        now: OffsetDateTime,
    ) -> Result<PreviewOutcome, ApiError> {
        match self {
            Self::Memory(store) => {
                store
                    .preview_review(
                        application_id,
                        decision,
                        role_id,
                        expected_revision,
                        auth,
                        method,
                        change,
                        expires_at,
                        now,
                    )
                    .await
            }
            Self::Sql(store) => {
                store
                    .preview_review(
                        application_id,
                        decision,
                        role_id,
                        expected_revision,
                        auth,
                        method,
                        change,
                        expires_at,
                        now,
                    )
                    .await
            }
        }
    }

    pub(crate) async fn set_role_permissions(
        &self,
        change: RolePermissionsChange<'_>,
        auth: &WriteAuth<'_>,
        write: SensitiveWrite<'_>,
    ) -> Result<RoleRecord, ApiError> {
        match self {
            Self::Memory(store) => store.set_role_permissions(change, auth, write).await,
            Self::Sql(store) => store.set_role_permissions(change, auth, write).await,
        }
    }

    /// Returns the user with the given id.
    pub async fn user(&self, id: &str) -> Result<Option<UserRecord>, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.user(id).await),
            Self::Sql(store) => store.user(id).await,
        }
    }

    /// Adds a role to a user, consuming the authorization in the same write.
    pub(crate) async fn assign_role(
        &self,
        assignment: RoleAssignment<'_>,
        auth: &WriteAuth<'_>,
        write: SensitiveWrite<'_>,
    ) -> Result<UserRecord, ApiError> {
        match self {
            Self::Memory(store) => store.assign_role(assignment, auth, write).await,
            Self::Sql(store) => store.assign_role(assignment, auth, write).await,
        }
    }

    pub(crate) async fn list_step_up_policies(
        &self,
        auth: &WriteAuth<'_>,
        clock: &dyn crate::service::Clock,
    ) -> Result<Vec<StepUpPolicy>, ApiError> {
        match self {
            Self::Memory(store) => store.list_step_up_policies(auth, clock).await,
            Self::Sql(store) => store.list_step_up_policies(auth, clock).await,
        }
    }

    pub(crate) async fn set_step_up_policy(
        &self,
        requested: StepUpPolicy,
        auth: &WriteAuth<'_>,
        clock: &dyn crate::service::Clock,
        audit: Option<&AuditWrite>,
    ) -> Result<StepUpPolicy, ApiError> {
        match self {
            Self::Memory(store) => {
                store
                    .set_step_up_policy(requested, auth, clock, audit)
                    .await
            }
            Self::Sql(store) => {
                store
                    .set_step_up_policy(requested, auth, clock, audit)
                    .await
            }
        }
    }

    pub(crate) async fn request_rules(
        &self,
        endpoint: Endpoint,
        token: Option<&str>,
        now: OffsetDateTime,
    ) -> Result<RequestRules, ApiError> {
        match self {
            Self::Memory(store) => {
                let state = store.lock().await;
                let session = token
                    .and_then(|token| state.sessions.get(token))
                    .filter(|session| session.expires_at > now);
                let rpc_allowed = !endpoint.role_scoped()
                    || session.is_none_or(|session| {
                        actor_grant_scope(&state, &session.user_id).allows_rpc(endpoint.name())
                    });
                let personal = session.and_then(|session| {
                    let rule = state.personal_rules.get(&session.user_id)?;
                    rule.quota.map(|_| (session.user_id.clone(), *rule))
                });
                Ok(RequestRules {
                    rpc_allowed,
                    endpoint: state
                        .endpoint_rules
                        .get(&endpoint)
                        .copied()
                        .unwrap_or_default(),
                    default: state.default_quota_rule,
                    personal,
                })
            }
            Self::Sql(store) => store.request_rules(endpoint, token, now).await,
        }
    }

    pub(crate) async fn get_quota_rule(
        &self,
        target: RuleTarget<'_>,
        auth: &WriteAuth<'_>,
        clock: &dyn crate::service::Clock,
    ) -> Result<RuleWithDefault, ApiError> {
        match self {
            Self::Memory(store) => {
                let state = store.lock().await;
                authorize_inner(&state, auth, clock.now_utc())?;
                Ok(RuleWithDefault {
                    rule: quota_rule(&state, target)?,
                    default: state.default_quota_rule,
                })
            }
            Self::Sql(store) => store.get_quota_rule(target, auth, clock).await,
        }
    }

    pub(crate) async fn list_endpoint_rules(
        &self,
        auth: &WriteAuth<'_>,
        clock: &dyn crate::service::Clock,
    ) -> Result<(HashMap<Endpoint, QuotaRule>, QuotaRule), ApiError> {
        match self {
            Self::Memory(store) => {
                let state = store.lock().await;
                authorize_inner(&state, auth, clock.now_utc())?;
                Ok((state.endpoint_rules.clone(), state.default_quota_rule))
            }
            Self::Sql(store) => store.list_endpoint_rules(auth, clock).await,
        }
    }

    pub(crate) async fn set_quota_rule(
        &self,
        target: RuleTarget<'_>,
        quota: Option<Quota>,
        expected_revision: i64,
        auth: &WriteAuth<'_>,
        clock: &dyn crate::service::Clock,
    ) -> Result<RuleWithDefault, ApiError> {
        match self {
            Self::Memory(store) => {
                let mut state = store.lock().await;
                authorize_inner(&state, auth, clock.now_utc())?;
                let revision = quota_rule(&state, target)?.next_revision(expected_revision)?;
                let rule = QuotaRule { revision, quota };
                match target {
                    RuleTarget::Endpoint(endpoint) => {
                        state.endpoint_rules.insert(endpoint, rule);
                    }
                    RuleTarget::User(id) => {
                        state.personal_rules.insert(id.to_owned(), rule);
                    }
                }
                Ok(RuleWithDefault {
                    rule,
                    default: state.default_quota_rule,
                })
            }
            Self::Sql(store) => {
                store
                    .set_quota_rule(target, quota, expected_revision, auth, clock)
                    .await
            }
        }
    }

    pub(crate) async fn set_default_quota_rule(
        &self,
        quota: Quota,
        expected_revision: i64,
        auth: &WriteAuth<'_>,
        clock: &dyn crate::service::Clock,
    ) -> Result<QuotaRule, ApiError> {
        match self {
            Self::Memory(store) => {
                let mut state = store.lock().await;
                authorize_inner(&state, auth, clock.now_utc())?;
                let revision = state.default_quota_rule.next_revision(expected_revision)?;
                let rule = QuotaRule {
                    revision,
                    quota: Some(quota),
                };
                state.default_quota_rule = rule;
                Ok(rule)
            }
            Self::Sql(store) => {
                store
                    .set_default_quota_rule(quota, expected_revision, auth, clock)
                    .await
            }
        }
    }

    pub(crate) async fn append_audit_rejection(&self, event: &AuditWrite) -> Result<(), ApiError> {
        match self {
            Self::Memory(store) => {
                store.lock().await.audit.append(event);
                Ok(())
            }
            Self::Sql(store) => store.append_audit(&event.event).await,
        }
    }

    pub(crate) async fn list_audit_events(
        &self,
        query: &AuditQuery<'_>,
        auth: &WriteAuth<'_>,
        clock: &dyn crate::service::Clock,
    ) -> Result<Vec<AuditRow>, ApiError> {
        match self {
            Self::Memory(store) => {
                let limit = usize::try_from(query.limit.saturating_add(1))
                    .map_err(|_| ApiError::new(BusinessCode::InternalError))?;
                let state = store.lock().await;
                authorize_inner(&state, auth, clock.now_utc())?;
                Ok(state
                    .audit
                    .rows
                    .iter()
                    .rev()
                    .filter(|row| query.matches(row))
                    .take(limit)
                    .cloned()
                    .collect())
            }
            Self::Sql(store) => store.list_audit_events(query, auth, clock).await,
        }
    }

    pub(crate) async fn verify_step_up(
        &self,
        target: StepUpTarget<'_>,
        auth: &WriteAuth<'_>,
        code: &str,
        clock: &dyn crate::service::Clock,
    ) -> Result<Confirmation, ApiError> {
        match self {
            Self::Memory(store) => store.verify_step_up(target, auth, code, clock).await,
            Self::Sql(store) => store.verify_step_up(target, auth, code, clock).await,
        }
    }

    /// Resolves a user's live effective permissions, failing closed with
    /// `service_unavailable` when the SQL backend cannot answer.
    pub async fn permissions_for_user(&self, user_id: &str) -> Result<Vec<Permission>, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.permissions_for_user(user_id).await),
            Self::Sql(store) => store.permissions_for_user(user_id).await,
        }
    }

    /// The provisioned user id for a subject whose application is `APPROVED`.
    pub async fn admitted_user_id(&self, subject: &str) -> Result<Option<String>, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.admitted_user_id(subject).await),
            Self::Sql(store) => store.admitted_user_id(subject).await,
        }
    }

    /// Returns the active TOTP binding for a user, if any.
    pub async fn totp_binding(&self, user_id: &str) -> Result<Option<TotpBinding>, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.totp_binding(user_id).await),
            Self::Sql(store) => store.totp_binding(user_id).await,
        }
    }

    /// Returns or creates the temporary binding secret for a valid challenge.
    pub async fn get_or_create_temp_secret(
        &self,
        challenge: &str,
        now: OffsetDateTime,
    ) -> Result<Option<TotpSecret>, ApiError> {
        match self {
            Self::Memory(store) => store.get_or_create_temp_secret(challenge, now).await,
            Self::Sql(store) => store.get_or_create_temp_secret(challenge, now).await,
        }
    }

    /// Verifies a TOTP code and atomically commits the first-binding activation
    /// and a fresh formal session.
    pub async fn verify_totp(
        &self,
        challenge: &str,
        code: &str,
        now: OffsetDateTime,
        session_expires_at: OffsetDateTime,
        request_id: &str,
    ) -> Result<TotpVerification, ApiError> {
        match self {
            Self::Memory(store) => {
                store
                    .verify_totp(challenge, code, now, session_expires_at, request_id)
                    .await
            }
            Self::Sql(store) => {
                store
                    .verify_totp(challenge, code, now, session_expires_at, request_id)
                    .await
            }
        }
    }

    /// Creates a login state and returns its token.
    pub async fn create_login_state(
        &self,
        purpose: ChallengePurpose,
        browser_nonce: &str,
        expires_at: OffsetDateTime,
    ) -> Result<String, ApiError> {
        match self {
            Self::Memory(store) => {
                store
                    .create_login_state(purpose, browser_nonce, expires_at)
                    .await
            }
            Self::Sql(store) => {
                store
                    .create_login_state(purpose, browser_nonce, expires_at)
                    .await
            }
        }
    }

    /// Consumes a login state bound to `browser_nonce`.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the shared short-term backend cannot
    /// answer.
    pub async fn consume_login_state(
        &self,
        token: &str,
        browser_nonce: &str,
        now: OffsetDateTime,
    ) -> Result<Option<ChallengePurpose>, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.consume_login_state(token, browser_nonce, now).await),
            Self::Sql(store) => store.consume_login_state(token, browser_nonce, now).await,
        }
    }

    /// Creates an application proof and returns its token.
    pub async fn create_proof(
        &self,
        subject: &str,
        expires_at: OffsetDateTime,
    ) -> Result<String, ApiError> {
        match self {
            Self::Memory(store) => store.create_proof(subject, expires_at).await,
            Self::Sql(store) => store.create_proof(subject, expires_at).await,
        }
    }

    /// Reads the proof's subject until expiry, including after submission.
    ///
    /// # Errors
    /// Returns `service_unavailable` when the shared short-term backend cannot answer.
    pub async fn lookup_proof(
        &self,
        token: &str,
        now: OffsetDateTime,
    ) -> Result<Option<String>, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.lookup_proof(token, now).await),
            Self::Sql(store) => store.lookup_proof(token, now).await,
        }
    }

    /// Claims the proof's single submission, retaining the subject for lookups.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the shared short-term backend cannot
    /// answer.
    pub async fn consume_proof(
        &self,
        token: &str,
        now: OffsetDateTime,
    ) -> Result<Option<String>, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.consume_proof(token, now).await),
            Self::Sql(store) => store.consume_proof(token, now).await,
        }
    }

    /// Creates a login challenge and returns its token.
    pub async fn create_challenge(
        &self,
        subject: &str,
        purpose: ChallengePurpose,
        binding_required: bool,
        expires_at: OffsetDateTime,
    ) -> Result<String, ApiError> {
        match self {
            Self::Memory(store) => {
                store
                    .create_challenge(subject, purpose, binding_required, expires_at)
                    .await
            }
            Self::Sql(store) => {
                store
                    .create_challenge(subject, purpose, binding_required, expires_at)
                    .await
            }
        }
    }

    /// Creates a session and returns its credential token, public id, and CSRF token.
    pub async fn create_session(
        &self,
        user_id: &str,
        permissions: Vec<Permission>,
        expires_at: OffsetDateTime,
    ) -> Result<(String, String, String), ApiError> {
        match self {
            Self::Memory(store) => store.create_session(user_id, permissions, expires_at).await,
            Self::Sql(store) => store.create_session(user_id, permissions, expires_at).await,
        }
    }

    /// Reads an active session by its credential token.
    pub async fn session(
        &self,
        token: &str,
        now: OffsetDateTime,
    ) -> Result<Option<SessionRecord>, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.session(token, now).await),
            Self::Sql(store) => store.session(token, now).await,
        }
    }

    /// Looks up a session credential, distinguishing expired from unknown.
    pub async fn lookup_session(
        &self,
        token: &str,
        now: OffsetDateTime,
    ) -> Result<SessionLookup, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.lookup_session(token, now).await),
            Self::Sql(store) => store.lookup_session(token, now).await,
        }
    }

    /// Revokes a session by its credential token.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the SQL backend cannot confirm the
    /// deletion; the caller must not report a successful logout in that case.
    pub async fn revoke_session(&self, token: &str) -> Result<(), ApiError> {
        match self {
            Self::Memory(store) => {
                store.revoke_session(token).await;
                Ok(())
            }
            Self::Sql(store) => store.revoke_session(token).await,
        }
    }

    /// Issues a confirmation token bound to the issuing session.
    pub async fn issue_confirmation(
        &self,
        session: &str,
        method: &str,
        target: &str,
        change: &str,
        revision: i64,
        expires_at: OffsetDateTime,
    ) -> Result<Confirmation, ApiError> {
        match self {
            Self::Memory(store) => {
                store
                    .issue_confirmation(session, method, target, change, revision, expires_at)
                    .await
            }
            Self::Sql(store) => {
                store
                    .issue_confirmation(session, method, target, change, revision, expires_at)
                    .await
            }
        }
    }
}

#[cfg(test)]
mod audit_tests {
    use time::{Duration, OffsetDateTime};

    use super::MemoryAudit;
    use crate::{
        domain::audit::{AuditEvent, AuditWrite},
        proto::admin::v1::{AuditMethod, AuditOutcome},
    };

    #[test]
    fn test_should_prune_memory_audit_without_reusing_event_ids() {
        let first = OffsetDateTime::UNIX_EPOCH + Duration::days(1);
        let mut write = AuditWrite {
            event: AuditEvent {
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
