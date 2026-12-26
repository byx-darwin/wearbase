//! Session-bound authorization shared by authenticated business writes.

use crate::{domain::Permission, service::Principal, store::WriteAuth};

pub(crate) fn write_auth<'a>(
    principal: &'a Principal,
    session_token: &'a str,
    required: &'a [Permission],
) -> WriteAuth<'a> {
    WriteAuth {
        session_token,
        operator_user_id: &principal.user_id,
        required,
    }
}
