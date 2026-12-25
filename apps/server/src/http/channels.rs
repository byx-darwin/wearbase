//! Shared transport dispatch for storage and notification RPCs.

// The two transports dispatch to the same concrete request, operation, and CSRF policy.
macro_rules! dispatch_integration {
    ($method:expr, $invoke:ident) => {
        match $method {
            "StorageService/ListProviders" => {
                $invoke!(
                    $crate::shared::channels::list_providers,
                    ListIntegrationProvidersRequest,
                    false,
                    Storage
                )
            }
            "NotificationService/ListProviders" => {
                $invoke!(
                    $crate::shared::channels::list_providers,
                    ListIntegrationProvidersRequest,
                    false,
                    Notification
                )
            }
            "StorageService/GetProviderConfig" => {
                $invoke!(
                    $crate::shared::channels::get_config,
                    GetIntegrationConfigRequest,
                    false,
                    Storage
                )
            }
            "StorageService/GetTopology" => {
                $invoke!(
                    $crate::modules::storage::topology::get,
                    GetStorageTopologyRequest,
                    false
                )
            }
            "StorageService/PutTestObject" => $invoke!(
                $crate::modules::storage::service::put_object,
                PutTestObjectRequest,
                true
            ),
            "StorageService/GetTestObject" => $invoke!(
                $crate::modules::storage::service::get_object,
                GetTestObjectRequest,
                true
            ),
            "StorageService/GetResult" => {
                $invoke!(
                    $crate::modules::storage::service::get_result,
                    GetIntegrationResultRequest,
                    false
                )
            }
            "NotificationService/GetChannelConfig" => {
                $invoke!(
                    $crate::shared::channels::get_config,
                    GetIntegrationConfigRequest,
                    false,
                    Notification
                )
            }
            "NotificationService/ListSmsScenes" => {
                $invoke!(
                    $crate::modules::notification::service::list_sms_scenes,
                    ListSmsScenesRequest,
                    false
                )
            }
            "NotificationService/ListTemplates" => {
                $invoke!(
                    $crate::modules::notification::service::list_templates,
                    ListNotificationTemplatesRequest,
                    false
                )
            }
            "NotificationService/SaveTemplate" => {
                $invoke!(
                    $crate::modules::notification::service::save_template,
                    SaveNotificationTemplateRequest,
                    true
                )
            }
            "NotificationService/PreviewTemplate" => {
                $invoke!(
                    $crate::modules::notification::service::preview_template,
                    PreviewNotificationRequest,
                    false
                )
            }
            "NotificationService/StartSmsSceneTest" => {
                $invoke!(
                    $crate::modules::notification::service::start_sms_scene_test,
                    StartSmsSceneTestRequest,
                    true
                )
            }
            "NotificationService/VerifySmsSceneTest" => {
                $invoke!(
                    $crate::modules::notification::service::verify_sms_scene_test,
                    VerifySmsSceneTestRequest,
                    true
                )
            }
            "NotificationService/SendTest" => {
                $invoke!(
                    $crate::modules::notification::service::send_test,
                    SendTestNotificationRequest,
                    true
                )
            }
            "NotificationService/GetResult" => {
                $invoke!(
                    $crate::modules::notification::service::get_result,
                    GetIntegrationResultRequest,
                    false
                )
            }
            _ => Err(ApiError::new(BusinessCode::NotFound)),
        }
    };
}

pub(crate) use dispatch_integration;
