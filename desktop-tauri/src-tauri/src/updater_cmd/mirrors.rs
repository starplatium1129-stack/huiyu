//! Only anonymous, public HUIYU release assets may use alternate transports.
//! Never give a mirror the manifest, signing key selection or installer arguments.
use reqwest::{header, redirect::Policy, Url};

const MIRRORS: [(&str, (&str, &str, &str)); 2] = [
    ("gh-proxy.org", ("备用源 1", "Mirror 1", "ミラー 1")),
    ("ghfast.top", ("备用源 2", "Mirror 2", "ミラー 2")),
];

fn mirror_host(url: &Url) -> bool {
    MIRRORS
        .iter()
        .any(|(host, _)| url.host_str() == Some(*host))
}

pub(super) fn redirect_policy() -> Policy {
    Policy::custom(|attempt| {
        let url = attempt.url();
        let allowed = url.scheme() == "https"
            && url.username().is_empty()
            && url.password().is_none()
            && url.port().is_none()
            && (mirror_host(url)
                || matches!(
                    url.host_str(),
                    Some(
                        "github.com"
                            | "release-assets.githubusercontent.com"
                            | "objects.githubusercontent.com"
                            | "github-releases.githubusercontent.com"
                    )
                ));
        if attempt.previous().first().is_some_and(mirror_host) && !allowed {
            return attempt.error("unapproved updater mirror redirect");
        }
        if attempt.previous().len() >= 10 {
            return attempt.error("too many updater redirects");
        }
        attempt.follow()
    })
}

pub(super) struct Source {
    pub url: Url,
    pub label: &'static str,
    pub primary: bool,
}

pub(super) fn sources(url: &Url, version: &str, headers: &header::HeaderMap) -> Vec<Source> {
    let mut list = vec![Source {
        url: url.clone(),
        label: crate::i18n::tr("官方源", "Official Source", "公式ソース"),
        primary: true,
    }];
    // The release publisher creates exactly these versioned URLs. Do not
    // proxy custom endpoints, credentials, opaque queries or arbitrary paths.
    let release_version = version.len() <= 64
        && version.split('.').count() == 3
        && version
            .split('.')
            .all(|n| !n.is_empty() && n.bytes().all(|c| c.is_ascii_digit()));
    let anonymous = headers
        .keys()
        .all(|n| matches!(n.as_str(), "accept" | "accept-encoding" | "user-agent"));
    let matches_asset = ["full", "upgrade"].iter().any(|kind| {
        let asset = format!("AI-CG-Studio_{version}_x64-{kind}-setup.exe");
        let repo = "https://github.com/starplatium1129-stack/huiyu/releases/download";
        url.as_str() == format!("{repo}/v{version}/{asset}")
    });
    if !release_version
        || !anonymous
        || !matches_asset
        || std::env::var_os("HUIYU_UPDATER_OFFICIAL_ONLY").as_deref()
            == Some(std::ffi::OsStr::new("1"))
    {
        return list;
    }
    // Same two public mirrors already used for this project's release assets
    // by huiyu-core; deliberately no environment/manifest-provided proxy URL.
    for (host, (zh, en, ja)) in MIRRORS {
        if let Ok(mirror) = Url::parse(&format!("https://{host}/{url}")) {
            list.push(Source {
                url: mirror,
                label: crate::i18n::tr(zh, en, ja),
                primary: false,
            });
        }
    }
    list
}
