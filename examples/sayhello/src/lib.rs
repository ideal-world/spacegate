use spacegate_plugin_abi::{
    export_dynamic_plugins, AbiError, AbiHeaderOp, AbiPluginConfig, AbiResponse, AbiResponseOutcome, DynamicPlugin, SG_CAP_RESPONSE_PHASE,
};

pub struct SayHelloPlugin;

impl DynamicPlugin for SayHelloPlugin {
    const CODE: &'static str = "sayhello";
    const CAPABILITIES: u64 = SG_CAP_RESPONSE_PHASE;
    const META_JSON: &'static str = r#"{"title":"Say Hello","description":"Adds a hello: world response header via C ABI v1"}"#;
    type RequestContext = ();

    fn create(_config: AbiPluginConfig) -> Result<Self, AbiError> {
        Ok(Self)
    }

    fn on_response(&self, _resp: AbiResponse<'_>, _ctx: Option<Self::RequestContext>) -> Result<AbiResponseOutcome, AbiError> {
        Ok(AbiResponseOutcome::continue_with(
            None,
            vec![AbiHeaderOp::Set {
                name: "hello".to_string(),
                value: "world".to_string(),
            }],
            None,
            Vec::new(),
        ))
    }
}

export_dynamic_plugins! {
    SayHelloPlugin
}
