//! Rules cannot turn missing, incomplete or under-sampled values into a recovery.

use super::{Observation, measurement, method, validate, window_end};
use crate::proto::admin::v1::{AlertQuery, AlertRule, MonitorPoint, MonitorResult};

fn sample() -> AlertRule {
    AlertRule {
        name: "HTTP error ratio".into(),
        kind: "http".into(),
        metric: "error_rate_pct".into(),
        audience: "all".into(),
        window_minutes: 5,
        comparator: "gt".into(),
        threshold: Some(0.5),
        min_samples: 10,
        trigger_windows: 3,
        recovery_windows: 2,
        ..AlertRule::default()
    }
}

#[test]
fn test_should_reject_invalid_drafts_and_ambiguous_actions() {
    let mut rule = sample();
    assert!(validate(&rule).is_ok());
    rule.threshold = Some(f64::NAN);
    assert!(validate(&rule).is_err());
    rule.threshold = Some(101.0);
    assert!(validate(&rule).is_err());
    rule = sample();
    rule.rpc = "ObservabilityService/GetOverview".into();
    assert!(validate(&rule).is_err());
    rule = sample();
    rule.trigger_windows = 0;
    assert!(validate(&rule).is_err());
    let mut req = AlertQuery {
        rule: Some(sample()),
        ..AlertQuery::default()
    };
    assert!(method(&req).is_ok());
    req.id = "a".repeat(32);
    assert!(method(&req).is_err());
}

#[test]
fn test_should_apply_thresholds_only_to_complete_windows() {
    let rule = sample();
    let mut point = MonitorPoint {
        count: Some(10.),
        error_rate_pct: Some(0.5),
        ..MonitorPoint::default()
    };
    let mut data = MonitorResult {
        state: "ok".into(),
        summary: Some(point.clone()),
        ..MonitorResult::default()
    };
    assert_eq!(measurement(&rule, Some(&data)).0, Observation::Normal);
    point.error_rate_pct = Some(0.51);
    data.summary = Some(point.clone());
    assert_eq!(measurement(&rule, Some(&data)).0, Observation::Exceeded);
    data.truncated = true;
    assert_eq!(measurement(&rule, Some(&data)).0, Observation::Unknown);
    data.truncated = false;
    for state in ["stale", "partial"] {
        data.state = state.into();
        assert_eq!(
            measurement(&rule, Some(&data)),
            (Observation::Unknown, None)
        );
    }
    data.state = "ok".into();
    point.count = Some(9.);
    data.summary = Some(point);
    assert_eq!(measurement(&rule, Some(&data)).0, Observation::Insufficient);
    assert_eq!(measurement(&rule, None).0, Observation::Unknown);
}

#[test]
fn test_should_leave_collection_delay_before_window_evaluation() {
    let now = time::OffsetDateTime::UNIX_EPOCH;
    assert_eq!(window_end(now + time::Duration::seconds(79)), now);
    assert_eq!(
        window_end(now + time::Duration::seconds(80)),
        now + time::Duration::seconds(60)
    );
}

#[test]
fn test_should_compare_redis_memory_in_the_mib_unit_shown_in_the_console() {
    let mut rule = sample();
    rule.kind = "redis".into();
    rule.audience.clear();
    rule.metric = "memory_mb".into();
    rule.threshold = Some(1.);
    let data = MonitorResult {
        state: "ok".into(),
        summary: Some(MonitorPoint {
            count: Some(10.),
            memory_bytes: Some(1_048_576.),
            ..MonitorPoint::default()
        }),
        ..MonitorResult::default()
    };
    assert_eq!(
        measurement(&rule, Some(&data)),
        (Observation::Normal, Some(1.))
    );
}

#[tokio::test]
async fn test_should_pause_failed_upstream_until_the_next_window() {
    use crate::domain::{ApiError, BusinessCode};

    let mut failures = 0;
    let down = || async { Err(ApiError::new(BusinessCode::ServiceUnavailable)) };
    let up = || async { Ok(MonitorResult::default()) };
    for _ in 0..2 {
        assert!(super::budgeted(&mut failures, down()).await.is_none());
    }
    assert!(super::budgeted(&mut failures, up()).await.is_some());
    assert_eq!(failures, 0);

    for _ in 0..3 {
        assert!(super::budgeted(&mut failures, down()).await.is_none());
    }
    let mut attempted = false;
    assert!(
        super::budgeted(&mut failures, async {
            attempted = true;
            Ok(MonitorResult::default())
        })
        .await
        .is_none()
    );
    assert!(!attempted);
    failures = 0;
    assert!(super::budgeted(&mut failures, up()).await.is_some());
}
