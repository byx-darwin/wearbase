//! Removes audit records past the configured PostgreSQL retention period.

use laravel::{Application, console::Console};

use crate::{service::AppState, store::Store};

/// Remove expired audit records in bounded batches.
#[derive(clap::Parser)]
#[command(name = "audit:prune")]
pub(crate) struct AuditPrune;

#[laravel::console::command]
impl AuditPrune {
    async fn handle(self, app: &Application, console: &mut Console) -> laravel::Result<()> {
        let state = app.resolve::<AppState>().await;
        let Store::Sql(store) = &state.store else {
            return Err(anyhow::anyhow!("audit:prune requires the PostgreSQL store").into());
        };
        let cutoff = (state.now() - state.config.audit_retention).unix_timestamp();
        let mut total = 0_u64;
        loop {
            let removed = store
                .prune_audit_batch(cutoff)
                .await
                .map_err(|_| anyhow::anyhow!("could not prune expired audit events"))?;
            total = total.saturating_add(removed);
            if removed < 1000 {
                break;
            }
        }
        console.line(format!("Removed {total} expired audit events."));
        Ok(())
    }
}
