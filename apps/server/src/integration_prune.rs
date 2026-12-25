//! Reconciles and expires integration test results.

use laravel::{Application, console::Console};

use crate::{
    modules::notification::service::reconcile_notification, proto::admin::v1::IntegrationProvider,
    service::AppState, shared::integration::IntegrationFamily, store::Store,
};

#[derive(clap::Parser)]
#[command(name = "integration-results:prune")]
pub(crate) struct IntegrationPrune;

#[laravel::console::command]
impl IntegrationPrune {
    async fn handle(self, app: &Application, console: &mut Console) -> laravel::Result<()> {
        let state = app.resolve::<AppState>().await;
        let Store::Sql(store) = &state.store else {
            return Err(
                anyhow::anyhow!("integration-results:prune requires the PostgreSQL store").into(),
            );
        };
        let now = state.now();
        for family in [IntegrationFamily::Storage, IntegrationFamily::Notification] {
            let cutoff = state.integrations.cutoff(family, now);
            let mut total = 0_u64;
            loop {
                let count = store
                    .prune_integration_batch(family, cutoff)
                    .await
                    .map_err(|_| {
                        anyhow::anyhow!("could not prune expired {} test results", family.code())
                    })?;
                total = total.saturating_add(count);
                if count < 1000 {
                    break;
                }
            }
            console.line(format!(
                "Removed {total} expired {} test results.",
                family.code()
            ));
        }
        Ok(())
    }
}

#[derive(clap::Parser)]
#[command(name = "integration-notifications:reconcile")]
pub(crate) struct IntegrationReconcile;

#[laravel::console::command]
impl IntegrationReconcile {
    async fn handle(self, app: &Application, console: &mut Console) -> laravel::Result<()> {
        let state = app.resolve::<AppState>().await;
        if !matches!(state.store, Store::Sql(_)) {
            return Err(anyhow::anyhow!(
                "integration-notifications:reconcile requires the PostgreSQL store"
            )
            .into());
        }
        let mut failed = 0;
        for provider in [IntegrationProvider::AwsSms, IntegrationProvider::AmazonSes] {
            for reference in state.integrations.references(provider) {
                if reconcile_notification(&state, provider, &reference)
                    .await
                    .is_err()
                {
                    failed += 1;
                }
            }
        }
        if failed > 0 {
            return Err(anyhow::anyhow!(
                "could not reconcile {failed} notification test profile(s)"
            )
            .into());
        }
        console.line("Notification test results reconciled.");
        Ok(())
    }
}
