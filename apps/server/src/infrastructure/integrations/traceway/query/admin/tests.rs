use super::*;

#[test]
fn test_should_accept_only_canonical_ids_and_snapshots() {
    assert!(!valid_id("0000000000000000", 16));
    assert!(!valid_id("0123456789ABCDEF", 16));
    assert!(!valid_id("0123456789///def", 16));
    assert!(valid_id("0123456789abcdef", 16));
    assert!(
        window(&MonitorQuery {
            from: "2026-01-01T01:00:00Z".into(),
            to: "2026-01-01T00:00:00Z".into(),
            ..Default::default()
        })
        .is_err()
    );
}

#[test]
fn test_should_not_average_latency_quantiles_or_turn_missing_into_zero() -> Result<()> {
    let sample = metrics::http_point(
        [
            Some(15.),
            None,
            Some(1.),
            Some(0.001),
            Some(0.02),
            Some(0.03),
            Some(0.0005),
        ],
        60.,
    )?;
    assert_eq!(sample.qps, Some(0.25));
    assert_eq!(sample.p50_ms, Some(0.5));
    assert_eq!(sample.p99_ms, Some(30.0));
    assert_eq!(sample.client_errors, Some(0.));
    assert_eq!(metrics::http_point([None; 7], 60.)?.error_rate_pct, None);
    assert!(metrics::http_point([Some(1.), None, Some(2.), None, None, None, None], 60.).is_err());
    Ok(())
}

#[test]
fn test_should_redact_raw_body_and_unknown_span_names() {
    assert!(!signals::allowed_event("SELECT login FROM users"));
    assert!(!signals::allowed_event("wearbase.unknown.secret"));
    assert!(signals::allowed_event("http.request.completed"));
    assert!(signals::child("postgresql SELECT", false, true).is_none());
    assert!(signals::child("redis GET", true, false).is_none());
    assert!(signals::child("postgresql SELECT password", true, true).is_none());
    assert!(signals::child("redis EVALSHA", true, true).is_some());
}

#[test]
fn test_should_reject_ambiguous_graph_windows_and_unavailable_rank_filters() {
    let invalid = MonitorQuery {
        trace_id: "0123456789abcdef0123456789abcdef".into(),
        root_span_id: "0123456789abcdef".into(),
        at: "2026-01-01T03:00:00Z".into(),
        from: "2026-01-01T00:00:00Z".into(),
        to: "2026-01-01T01:00:00Z".into(),
        ..Default::default()
    };
    assert!(validate("GetTrace", &invalid).is_err());
    assert!(
        validate(
            "ListEndpoints",
            &MonitorQuery {
                status: "403".into(),
                from: invalid.from,
                to: invalid.to,
                ..Default::default()
            }
        )
        .is_err()
    );
}
