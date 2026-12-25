//! Correlates protected write outcomes and serves the restricted audit history.

use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use crate::{
    domain::{ApiError, BusinessCode, Permission, invalid},
    modules::audit::domain::{AuditEvent, AuditQuery, AuditRow, AuditWrite, SensitiveOperation},
    proto::admin::v1::{self, AuditMethod, AuditOutcome},
    service::{AppState, Principal, resolve_principal, rfc3339},
    shared::guards,
};

pub(crate) struct MutationMetadata<'a> {
    pub(crate) endpoint: crate::modules::quota::domain::Endpoint,
    pub(crate) request_id: &'a str,
    pub(crate) session_token: Option<&'a str>,
    pub(crate) csrf_token: Option<&'a str>,
    pub(crate) origin: Option<&'a str>,
    pub(crate) fetch_site: Option<&'a str>,
    pub(crate) now: OffsetDateTime,
}

/// Whether a confirmation-required response rejected a submitted credential.
pub(crate) trait AuditedInput {
    fn submitted_confirmation(&self) -> bool;
    fn monitor_stats(&self) -> Option<super::domain::MonitorAudit> {
        None
    }
}

impl AuditedInput for v1::AlertQuery {
    fn submitted_confirmation(&self) -> bool {
        !self.confirmation_id.is_empty()
    }
}
impl AuditedInput for v1::MonitorQuery {
    fn monitor_stats(&self) -> Option<super::domain::MonitorAudit> {
        let parse = |value: &str| {
            OffsetDateTime::parse(value, &Rfc3339)
                .ok()
                .map(OffsetDateTime::unix_timestamp)
        };
        let at = parse(&self.at);
        Some(super::domain::MonitorAudit {
            from: parse(&self.from).or(at),
            to: parse(&self.to).or(at),
            rows: 0,
            duration_ms: 0,
        })
    }
    fn submitted_confirmation(&self) -> bool {
        false
    }
}

impl AuditedInput for v1::ReviewIncidentRequest {
    fn submitted_confirmation(&self) -> bool {
        false
    }
}

impl AuditedInput for v1::UpdateUserRequest {
    fn submitted_confirmation(&self) -> bool {
        false
    }
}

impl AuditedInput for v1::SaveDepartmentRequest {
    fn submitted_confirmation(&self) -> bool {
        false
    }
}

impl AuditedInput for v1::SaveMenuRuleRequest {
    fn submitted_confirmation(&self) -> bool {
        false
    }
}

impl AuditedInput for v1::ReviewRequest {
    fn submitted_confirmation(&self) -> bool {
        self.confirmation_token
            .as_ref()
            .is_some_and(|token| !token.is_empty())
    }
}

impl AuditedInput for v1::AssignRoleRequest {
    fn submitted_confirmation(&self) -> bool {
        self.confirmation_token
            .as_ref()
            .is_some_and(|token| !token.is_empty())
    }
}

impl AuditedInput for v1::SetRolePermissionsRequest {
    fn submitted_confirmation(&self) -> bool {
        self.confirmation_token
            .as_ref()
            .is_some_and(|token| !token.is_empty())
    }
}

impl AuditedInput for v1::SetStepUpPolicyRequest {
    fn submitted_confirmation(&self) -> bool {
        false
    }
}

impl AuditedInput for v1::SetIntegrationConfigRequest {
    fn submitted_confirmation(&self) -> bool {
        false
    }
}

impl AuditedInput for v1::ConfirmTotpReplacementRequest {
    fn submitted_confirmation(&self) -> bool {
        false
    }
}

impl AuditedInput for v1::ConfirmProfileEmailRequest {
    fn submitted_confirmation(&self) -> bool {
        false
    }
}

pub(crate) async fn execute<Req: AuditedInput, Output>(
    state: &AppState,
    metadata: MutationMetadata<'_>,
    operation: SensitiveOperation,
    decode: impl FnOnce() -> Result<Req, ApiError>,
    apply: impl AsyncFnOnce(
        &AppState,
        &Principal,
        &str,
        &Req,
        OffsetDateTime,
        Option<&AuditWrite>,
    ) -> Result<Output, ApiError>,
) -> Result<Output, ApiError> {
    // The quota gate also enforces RPC scope after charging the buckets.
    // Audit that refusal for monitoring, but never log throttled or cross-site traffic.
    let scope_denial = match guards::check_rate_limit(
        state,
        metadata.endpoint,
        metadata.session_token,
        metadata.fetch_site,
        metadata.now,
    )
    .await
    {
        Ok(()) => None,
        Err(error)
            if error.code() == BusinessCode::PermissionDenied
                && metadata
                    .endpoint
                    .name()
                    .starts_with("ObservabilityService/")
                && !matches!(metadata.fetch_site, Some("cross-site" | "same-site")) =>
        {
            Some(error)
        }
        Err(error) => return Err(error),
    };
    let mut audit = AuditWrite {
        event: AuditEvent {
            monitor_query: None,
            request_id: metadata.request_id.to_owned(),
            actor_user_id: String::new(),
            method: operation.wire(),
            occurred_at: metadata.now,
            outcome: AuditOutcome::Succeeded,
            business_code: 200,
        },
        retain_from: (metadata.now - state.config.audit_retention).unix_timestamp(),
    };
    let started = std::time::Instant::now();
    let mut submitted_confirmation = false;
    let result = async {
        let bound_session = guards::resolve_session(state, metadata.session_token, metadata.now)
            .await
            .and_then(|session| {
                guards::check_write_binding(state, metadata.origin, metadata.csrf_token, &session)?;
                Ok(session)
            });
        if let Ok(session) = &bound_session {
            audit.event.actor_user_id.clone_from(&session.user_id);
        }
        if let Some(error) = scope_denial {
            // Preserve the original 403 even if the body is malformed. Never
            // apply a denied request or retain raw filters or confirmation IDs.
            if bound_session.is_ok() {
                audit.event.monitor_query = decode().ok().and_then(|q| q.monitor_stats());
            }
            return Err(error);
        }
        let request = decode()?;
        audit.event.monitor_query = request.monitor_stats();
        submitted_confirmation = request.submitted_confirmation();
        let session = bound_session?;
        let principal = resolve_principal(state, &session).await?;
        apply(
            state,
            &principal,
            &session.token,
            &request,
            metadata.now,
            Some(&audit),
        )
        .await
    }
    .await;
    if let Err(error) = &result
        && (submitted_confirmation || error.code() != BusinessCode::ConfirmationRequired)
        && error.code().http_status().is_client_error()
    {
        if let Some(query) = &mut audit.event.monitor_query {
            query.duration_ms = started.elapsed().as_millis();
        }
        audit.event.outcome = AuditOutcome::Rejected;
        audit.event.business_code = error.code().code();
        if let Err(error) = state.store.append_audit_record(&audit).await {
            // A recording failure must not turn a denied request into an allowed write.
            tracing::warn!(name: "wearbase.audit.rejection.unavailable",
                code = error.code().code(),
                "could not persist audit rejection"
            );
        }
    }
    result
}

pub(crate) async fn write_step_up_policy(
    state: &AppState,
    principal: &Principal,
    session_token: &str,
    request: &v1::SetStepUpPolicyRequest,
    _now: OffsetDateTime,
    event: Option<&AuditWrite>,
) -> Result<v1::StepUpPolicyItem, ApiError> {
    crate::modules::iam::security::set_step_up_policy_with_audit(
        state,
        principal,
        session_token,
        request,
        event,
    )
    .await
}

fn timestamp(text: Option<&str>, field: &'static str) -> Result<Option<OffsetDateTime>, ApiError> {
    text.map(|value| {
        if value.len() > 45 {
            return Err(invalid(field, "invalid"));
        }
        OffsetDateTime::parse(value, &Rfc3339).map_err(|_| invalid(field, "invalid"))
    })
    .transpose()
}

fn second_boundary(instant: OffsetDateTime) -> i64 {
    // Compare second-precision events to fractional boundaries by rounding
    // the boundary up for both inclusive start and exclusive end.
    instant.unix_timestamp() + i64::from(instant.nanosecond() != 0)
}

fn query_from<'a>(
    state: &AppState,
    request: &'a v1::ListEventsRequest,
) -> Result<AuditQuery<'a>, ApiError> {
    let now = state.now();
    let cutoff = (now - state.config.audit_retention).unix_timestamp();
    let from = timestamp(request.from_time.as_deref(), "fromTime")?;
    let to = timestamp(request.to_time.as_deref(), "toTime")?;
    if from.zip(to).is_some_and(|(from, to)| from >= to) {
        return Err(invalid("toTime", "must_follow_start"));
    }
    let request_id = request.request_id.as_deref();
    if request_id.is_some_and(|id| {
        id.is_empty()
            || id.len() > 128
            || !id.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b':')
            })
    }) {
        return Err(invalid("requestId", "invalid"));
    }
    let actor_user_id = request.actor_user_id.as_deref();
    if actor_user_id.is_some_and(|actor| {
        actor.len() > 1020 || actor.chars().count() > 255 || actor.chars().any(char::is_control)
    }) {
        return Err(invalid("actorUserId", "invalid"));
    }
    let method = AuditMethod::try_from(request.method).map_err(|_| invalid("method", "invalid"))?;
    let outcome =
        AuditOutcome::try_from(request.outcome).map_err(|_| invalid("outcome", "invalid"))?;
    if !(0..=100).contains(&request.page_size) {
        return Err(invalid("pageSize", "out_of_range"));
    }
    if request.before_event_id.is_some_and(|value| value <= 0) {
        return Err(invalid("beforeEventId", "invalid"));
    }
    let upper_bound = now.unix_timestamp().saturating_add(1);
    Ok(AuditQuery {
        request_id,
        actor_user_id,
        method: (method != AuditMethod::Unspecified).then_some(method),
        outcome: (outcome != AuditOutcome::Unspecified).then_some(outcome),
        from_inclusive: from.map_or(cutoff, second_boundary).max(cutoff),
        to_exclusive: to.map_or(upper_bound, second_boundary).min(upper_bound),
        before_id: request.before_event_id,
        limit: if request.page_size == 0 {
            30
        } else {
            request.page_size
        },
    })
}

fn event_item(row: AuditRow) -> v1::AuditEventItem {
    v1::AuditEventItem {
        event_id: row.id,
        request_id: row.event.request_id,
        actor_user_id: (!row.event.actor_user_id.is_empty()).then_some(row.event.actor_user_id),
        method: row.event.method.into(),
        occurred_at: rfc3339(row.event.occurred_at),
        outcome: row.event.outcome.into(),
        business_code: row.event.business_code,
    }
}

pub(crate) async fn list_events(
    state: &AppState,
    principal: &Principal,
    session_token: &str,
    request: &v1::ListEventsRequest,
) -> Result<v1::ListEventsResponse, ApiError> {
    if !principal.can(Permission::AuditRead) {
        return Err(ApiError::new(BusinessCode::PermissionDenied));
    }
    let query = query_from(state, request)?;
    let limit =
        usize::try_from(query.limit).map_err(|_| ApiError::new(BusinessCode::InternalError))?;
    let auth = crate::modules::iam::security::write_auth(
        principal,
        session_token,
        &[Permission::AuditRead],
    );
    let mut rows = state
        .store
        .list_audit_events(&query, &auth, state.clock.as_ref())
        .await?;
    let next_before_event_id = if rows.len() > limit {
        rows.pop();
        rows.last().map(|row| row.id)
    } else {
        None
    };
    Ok(v1::ListEventsResponse {
        items: rows.into_iter().map(event_item).collect(),
        next_before_event_id,
    })
}
