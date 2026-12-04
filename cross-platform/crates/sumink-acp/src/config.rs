use crate::{AcpError, AcpPresetDto, AcpTargetRequest};
use std::{
    collections::HashSet,
    env,
    path::{Path, PathBuf},
};

fn home() -> Option<PathBuf> {
    env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
}

pub fn search_path() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    #[cfg(unix)]
    {
        dirs.extend(home().map(|p| p.join(".local/bin")));
        dirs.extend(["/opt/homebrew/bin".into(), "/usr/local/bin".into()]);
        if let Some(home) = home() {
            dirs.extend([home.join(".npm-global/bin"), home.join("bin")]);
        }
    }
    #[cfg(windows)]
    for (key, suffix) in [("LOCALAPPDATA", "Programs"), ("APPDATA", "npm")] {
        dirs.extend(env::var_os(key).map(|p| PathBuf::from(p).join(suffix)));
    }
    dirs.extend(
        env::split_paths(&env::var_os("PATH").unwrap_or_default())
            .filter(|p| !p.as_os_str().is_empty()),
    );
    let mut seen = HashSet::new();
    dirs.retain(|p| seen.insert(p.clone()));
    dirs
}

pub fn split_arguments(s: &str) -> Vec<String> {
    let (mut words, mut current, mut quote, mut token) = (Vec::new(), String::new(), None, false);
    for c in s.chars() {
        if let Some(q) = quote {
            if c == q {
                quote = None
            } else {
                current.push(c)
            }
        } else if matches!(c, '\'' | '"') {
            quote = Some(c);
            token = true;
        } else if c.is_whitespace() {
            if token {
                words.push(std::mem::take(&mut current));
                token = false;
            }
        } else {
            current.push(c);
            token = true;
        }
    }
    if token {
        words.push(current);
    }
    words
}

fn executable(path: &Path) -> bool {
    let Ok(meta) = path.metadata() else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(windows)]
    {
        path.extension().and_then(|s| s.to_str()).is_some_and(|s| {
            ["exe", "cmd", "bat"]
                .iter()
                .any(|ext| s.eq_ignore_ascii_case(ext))
        })
    }
}

pub fn locate(command: &str) -> Option<PathBuf> {
    let command = command.trim();
    if command.is_empty() {
        return None;
    }
    let path = Path::new(command);
    let candidates = if path.components().count() > 1 || path.is_absolute() {
        vec![if let Ok(rest) = path.strip_prefix("~") {
            home()?.join(rest)
        } else {
            path.into()
        }]
    } else {
        search_path().into_iter().map(|d| d.join(path)).collect()
    };
    for path in candidates {
        if executable(&path) {
            return std::path::absolute(path).ok();
        }
        #[cfg(windows)]
        if path.extension().is_none() {
            for ext in ["exe", "cmd", "bat"] {
                let p = path.with_extension(ext);
                if executable(&p) {
                    return std::path::absolute(p).ok();
                }
            }
        }
    }
    None
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
pub(crate) struct Target {
    pub path: PathBuf,
    pub args: Vec<String>,
}
impl TryFrom<&AcpTargetRequest> for Target {
    type Error = AcpError;
    fn try_from(req: &AcpTargetRequest) -> Result<Self, AcpError> {
        let path =
            locate(&req.command).ok_or_else(|| AcpError::LaunchFailed(req.command.clone()))?;
        Ok(Self {
            path,
            args: split_arguments(&req.arguments),
        })
    }
}

pub fn default_presets() -> Vec<AcpPresetDto> {
    let claude = ["claude-agent-acp", "claude-code-acp"]
        .into_iter()
        .find(|c| locate(c).is_some());
    let codex = locate("codex-acp").map(|_| "codex-acp");
    [
        ("antigravity", "Antigravity", Some("agy"), "acp"),
        (
            "claude-code",
            "Claude Code",
            claude,
            "-y @agentclientprotocol/claude-agent-acp",
        ),
        ("codex", "Codex", codex, "-y @agentclientprotocol/codex-acp"),
    ]
    .into_iter()
    .map(|(id, name, cmd, fallback)| {
        let command = cmd.unwrap_or("npx");
        let path = locate(command);
        AcpPresetDto {
            id: format!("acp.{id}"),
            name: format!("{name} (ACP)"),
            command: command.into(),
            arguments: if cmd.is_none() || id == "antigravity" {
                fallback.into()
            } else {
                String::new()
            },
            available: path.is_some(),
            resolved_path: path.map(|p| p.to_string_lossy().into_owned()),
            is_npx: cmd.is_none(),
        }
    })
    .collect()
}
