use super::*;
use crate::chat::ChannelTurnOptions;
use huiyu_channels::qq::ambient::parse_reply;

pub(super) async fn run(
    activity: &GroupChat,
    app: &AppState,
    storage: &Storage,
    settings: &Settings,
    bindings: &BindingUpdates,
    api: &Api,
    cancel: &CancellationToken,
) {
    let Some(chat) = app.chat.as_ref() else {
        return;
    };
    let mut tick = tokio::time::interval(Duration::from_secs(2));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    while is_current(app, storage) {
        tokio::select! {
            _ = cancel.cancelled() => return,
            _ = tick.tick() => {}
        }
        let candidate = activity.take_candidate(&bindings.borrow());
        let Some(candidate) = candidate else { continue };
        let target = Destination {
            scope: QqScope::Group,
            id: &candidate.group,
        };
        let session = api.conversation_id(QqScope::Group, &candidate.group);
        let messages = [json!({"role":"user","content":candidate.content})];
        let result = tokio::time::timeout(
            Duration::from_secs(16),
            chat.channel_turn(
                app,
                &settings.character,
                &session,
                &messages,
                ChannelTurnOptions {
                    in_group: true,
                    ambient_group: true,
                    is_owner: candidate.owner.as_deref()
                        == Some(candidate.latest_member.as_str()),
                    owner_bond: settings.owner_bond_kind(),
                    owner_call_name: &settings.owner_call_name,
                    owner_note: &settings.owner_note,
                    provider: settings.chat_provider_for(QqScope::Group),
                    ..Default::default()
                },
                cancel,
            ),
        )
        .await;
        if cancel.is_cancelled() || !is_current(app, storage) {
            return;
        }
        let tag = message_tag(&candidate.id);
        let follow_up = candidate.follow_up;
        let reply = match result {
            Ok(Ok(reply)) if reply.tools.is_empty() => match parse_reply(&reply.text) {
                Ok(Some(reply)) => reply,
                Ok(None) => {
                    eprintln!("QQ 群聊选择不接话：msg={tag} follow_up={follow_up}");
                    continue;
                }
                Err(()) => {
                    eprintln!("QQ 群聊接话判断结果无效：msg={tag} follow_up={follow_up}");
                    continue;
                }
            },
            Ok(Ok(_)) => {
                eprintln!("QQ 群聊接话判断返回操作：msg={tag} follow_up={follow_up}");
                continue;
            }
            Ok(Err(error)) => {
                eprintln!(
                    "QQ 群聊接话判断未完成：{} msg={tag} follow_up={follow_up}",
                    error.code
                );
                continue;
            }
            Err(_) => {
                eprintln!("QQ 群聊接话判断超时：msg={tag} follow_up={follow_up}");
                continue;
            }
        };
        if !bindings.borrow().allows(target) || !activity.still_relevant(&candidate) {
            eprintln!("QQ 群聊接话时机已过：msg={tag} follow_up={follow_up}");
            continue;
        }
        // Reserve the cooldown even if QQ leaves the delivery result uncertain.
        activity.reserve_reply(&candidate);
        match api.text(target, &candidate.id, &reply).await {
            Ok(()) => eprintln!("QQ 群聊自然接话已送达：msg={tag} follow_up={follow_up}"),
            Err(error) => eprintln!(
                "QQ 群聊自然接话发送失败：{} msg={tag} follow_up={follow_up}",
                error.code
            ),
        }
    }
}
