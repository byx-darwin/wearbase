use std::collections::HashMap;

use super::{render_template, validate_template};
use crate::{
    domain::BusinessCode,
    proto::admin::v1::{IntegrationProvider, IntegrationTemplate},
};

fn email_template(html: &str, name: &str) -> IntegrationTemplate {
    IntegrationTemplate {
        provider: IntegrationProvider::AmazonSes.into(),
        template_id: "test".into(),
        subject: Some("Test".into()),
        html: Some(html.into()),
        variables: vec![name.into()],
        ..Default::default()
    }
}

#[test]
fn test_should_reject_variable_declarations_that_cannot_be_placeholders() {
    for name in ["9name", "-name", "full-name", "名", ""] {
        let template = email_template("<p>Hello</p>", name);
        assert!(
            matches!(
                validate_template(&template),
                Err(error) if error.code() == BusinessCode::InvalidField
            ),
            "accepted declaration {name:?}"
        );
        let values = HashMap::from([(name.to_owned(), "Example".to_owned())]);
        assert!(
            matches!(
                render_template(&template, &values),
                Err(error) if error.code() == BusinessCode::InvalidField
            ),
            "rendered a declaration that cannot be referenced {name:?}"
        );
    }
}

#[test]
fn test_should_reject_html_variables_outside_text_nodes_at_save_and_render() {
    let values = HashMap::from([("name".to_owned(), "Test".to_owned())]);
    for html in [
        r#"<a href="{{name}}">link</a>"#,
        r#"<p title="{{name}}">text</p>"#,
        "<p class={{name}}>text</p>",
        r#"<p onclick="fn('{{name}}')">text</p>"#,
        r#"<p style="color: {{name}}">text</p>"#,
        "<!-- {{name}} -->",
        "<SCRIPT>{{name}}</SCRIPT>",
        "<style>{{name}}</style>",
        "<textarea>{{name}}</textarea>",
        "<title>{{name}}</title>",
        "<noembed>{{name}}</noembed>",
        "<plaintext>text</plaintext>{{name}}",
        "<svg><text>{{name}}</text></svg>",
        "<{{name}}>text",
        "<style />{{name}}",
        r#"<p title="> {{name}}" >text</p>"#,
        r#"<p title=invalid"quote>{{name}}</p>"#,
    ] {
        let template = email_template(html, "name");
        assert!(
            matches!(
                validate_template(&template),
                Err(error) if error.code() == BusinessCode::InvalidField
            ),
            "saved unsafe template {html:?}"
        );
        assert!(
            matches!(
                render_template(&template, &values),
                Err(error) if error.code() == BusinessCode::InvalidField
            ),
            "rendered unsafe template {html:?}"
        );
    }
}

#[test]
fn test_should_escape_html_text_variables_and_preserve_static_markup() {
    let html = concat!(
        "<!doctype html><!-- email -->",
        "<style>p { color: red }</style>",
        "<title>Test</title>",
        r#"<p title="static > text"><b>{{_name2}}</b> &amp; {{_name2}}</p>"#,
    );
    let template = email_template(html, "_name2");
    let values = HashMap::from([("_name2".to_owned(), "<&\"'>".to_owned())]);
    assert!(validate_template(&template).is_ok());
    let preview = render_template(&template, &values);
    assert!(matches!(
        preview,
        Ok(value) if value.html.as_deref() == Some(concat!(
            "<!doctype html><!-- email -->",
            "<style>p { color: red }</style>",
            "<title>Test</title>",
            r#"<p title="static > text"><b>&lt;&amp;&quot;&#39;&gt;</b> &amp; &lt;&amp;&quot;&#39;&gt;</p>"#,
        ))
    ));
}

#[test]
fn test_should_reject_placeholder_contexts_dependent_on_parser_modes() {
    let values = HashMap::from([("name".to_owned(), "Test".to_owned())]);
    for html in [
        "<frameset>{{name}}</frameset>",
        "<select><option>{{name}}</option></select>",
        "<!--><script> -->{{name}}</script>",
        "<!-- lead--!><script> -->{{name}}</script>",
        "<script><!-- <script> </script>{{name}}</script>",
    ] {
        let template = email_template(html, "name");
        assert!(
            matches!(
                render_template(&template, &values),
                Err(error) if error.code() == BusinessCode::InvalidField
            ),
            "rendered template with ambiguous parsing {html:?}"
        );
    }
}

#[test]
fn test_should_preserve_static_html_with_no_placeholders() {
    let html = "<html><body><svg><text>Static</text></svg></body></html>";
    let mut template = email_template(html, "unused");
    template.variables.clear();
    assert!(validate_template(&template).is_ok());
    assert!(matches!(
        render_template(&template, &HashMap::new()),
        Ok(value) if value.html.as_deref() == Some(html)
    ));
}
