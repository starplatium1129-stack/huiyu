#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ChannelProvider {
    #[default]
    Default,
    ChatGpt,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ChannelOwnerBond {
    #[default]
    Default,
    Close,
    Intimate,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct ChannelTurnOptions<'a> {
    pub drawing: bool,
    pub voice: bool,
    pub caption_only: bool,
    pub in_group: bool,
    pub ambient_group: bool,
    pub is_owner: bool,
    pub owner_bond: ChannelOwnerBond,
    pub owner_call_name: &'a str,
    pub owner_note: &'a str,
    pub provider: ChannelProvider,
    pub memories: &'a [String],
    pub delivery_issue: Option<&'a str>,
}

pub struct ChannelTool {
    pub id: String,
    pub name: String,
    pub arguments: String,
    pub signature: Option<String>,
}

pub struct ChannelReply {
    pub text: String,
    pub tools: Vec<ChannelTool>,
}
