//! Native-only signed staging and the exact installed host handoff. Never calls Update::install.
#[cfg(target_os = "macos")]
mod platform {
    use ashlr_desktop::{
        native_update_client::{allowed_url, check_due, client, discovery, POLL_INTERVAL},
        native_updates as policy,
    };
    use futures_util::StreamExt;
    use policy::{Phase, UpdateState};
    use serde_json::Value;
    use std::{
        fs,
        io::Read,
        os::unix::{fs::MetadataExt, io::AsRawFd},
        path::PathBuf,
        process::{Command, Stdio},
        sync::{Arc, Mutex},
        thread,
        time::{Duration, Instant},
    };
    use tauri::{AppHandle, Emitter, Listener, Manager};

    const ACK_LIMIT: usize = 64 * 1024;
    const EXPECTED_CURRENT: &str = ".local/share/ashlr/current";
    const PREPARE_BUDGET: Duration = Duration::from_secs(600);
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum HostVerb {
        Inspect,
        Prepare,
        Apply,
    }
    impl HostVerb {
        fn as_str(self) -> &'static str {
            match self {
                Self::Inspect => "inspect",
                Self::Prepare => "prepare",
                Self::Apply => "apply",
            }
        }
    }
    #[derive(Clone)]
    struct Stage {
        id: String,
        version: String,
        path_env: String,
    }
    struct Inner {
        state: UpdateState,
        epoch: u64,
        checking: bool,
        stage: Option<Stage>,
        handoff: bool,
        abort: Option<futures_util::future::AbortHandle>,
    }
    #[derive(Clone)]
    pub struct Updates(Arc<Mutex<Inner>>);
    fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
        m.lock().unwrap_or_else(|p| p.into_inner())
    }
    fn publish(app: &AppHandle, inner: &Inner) {
        if let Some(home) = crate::fleet_ops::home_dir() {
            let _ = policy::publish_status(&home, &inner.state);
        }
        publish_ui(app, inner);
    }
    fn publish_ui(app: &AppHandle, inner: &Inner) {
        let _ = app.emit(policy::STATE_EVENT, &inner.state);
        if let Some(window) = app.get_webview_window(crate::MAIN_WINDOW_LABEL) {
            let _ = window.eval(policy::state_script(&inner.state));
        }
    }
    fn change(
        app: &AppHandle,
        updates: &Updates,
        epoch: u64,
        phase: Phase,
        reason: Option<&str>,
    ) -> bool {
        let mut i = lock(&updates.0);
        if i.epoch != epoch || !i.state.enabled {
            return false;
        }
        i.state.phase = phase;
        i.state.reason = reason.map(str::to_owned);
        publish(app, &i);
        true
    }
    fn trusted_config() -> Result<(String, String, String), &'static str> {
        let config: Value = serde_json::from_str(include_str!("../tauri.conf.json"))
            .map_err(|_| "uncommissioned-key")?;
        let key = config["plugins"]["updater"]["pubkey"]
            .as_str()
            .ok_or("uncommissioned-key")?;
        // Validate a real key shape without treating a placeholder as enabled trust.
        policy::validate_public_key(key).map_err(|_| "uncommissioned-key")?;
        let endpoints = config["plugins"]["updater"]["endpoints"]
            .as_array()
            .ok_or("uncommissioned-key")?;
        if endpoints.len() != 1 {
            return Err("uncommissioned-key");
        }
        let endpoint = endpoints[0].as_str().ok_or("uncommissioned-key")?;
        let repository = ["ashlrai/ashlr-hub", "ashlrai/phantom"]
            .into_iter()
            .find(|r| {
                endpoint == format!("https://github.com/{r}/releases/latest/download/latest.json")
            })
            .ok_or("uncommissioned-key")?;
        Ok((key.to_owned(), endpoint.to_owned(), repository.to_owned()))
    }
    async fn fetch(
        client: &reqwest::Client,
        url: &str,
        limit: u64,
        app: &AppHandle,
        updates: &Updates,
        epoch: u64,
    ) -> Result<Vec<u8>, &'static str> {
        let request_url = reqwest::Url::parse(url).map_err(|_| "download-unavailable")?;
        if !allowed_url(&request_url) {
            return Err("download-unavailable");
        }
        let response = client
            .get(request_url)
            .timeout(Duration::from_secs(600))
            .send()
            .await
            .map_err(|_| "download-unavailable")?;
        if !response.status().is_success() || !allowed_url(response.url()) {
            return Err("download-unavailable");
        }
        if response.content_length().is_some_and(|n| n > limit) {
            return Err("download-size");
        }
        let mut bytes = Vec::new();
        let mut chunks = response.bytes_stream();
        let mut last_report = Instant::now();
        while let Some(chunk) = chunks.next().await {
            let chunk = chunk.map_err(|_| "download-unavailable")?;
            policy::extend_download(&mut bytes, &chunk, limit).map_err(|_| "download-size")?;
            let mut i = lock(&updates.0);
            if i.epoch != epoch || !i.state.enabled {
                return Err("disabled");
            }
            i.state.bytes_received = bytes.len() as u64;
            if last_report.elapsed() >= Duration::from_millis(200) {
                publish_ui(app, &i);
                last_report = Instant::now();
            }
        }
        publish_ui(app, &lock(&updates.0));
        Ok(bytes)
    }
    pub(crate) fn current_cli(home: &std::path::Path) -> Result<PathBuf, &'static str> {
        let pointer = home.join(EXPECTED_CURRENT);
        let named = fs::symlink_metadata(&pointer).map_err(|_| "host-unavailable")?;
        if !named.file_type().is_symlink() || named.uid() != unsafe { libc::geteuid() } {
            return Err("host-unavailable");
        }
        let target = fs::read_link(&pointer).map_err(|_| "host-unavailable")?;
        let releases = home.join(".local/share/ashlr/releases");
        if target.parent() != Some(releases.as_path())
            || !target
                .file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|s| {
                    s.len() == 40
                        && s.bytes()
                            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                })
        {
            return Err("host-unavailable");
        }
        if fs::canonicalize(&target).ok().as_ref() != Some(&target) {
            return Err("host-unavailable");
        }
        let mut at = home.to_path_buf();
        for component in [
            ".local",
            "share",
            "ashlr",
            "releases",
            target.file_name().unwrap().to_str().unwrap(),
            "bin",
        ] {
            at.push(component);
            let d = fs::symlink_metadata(&at).map_err(|_| "host-unavailable")?;
            if !d.is_dir()
                || d.file_type().is_symlink()
                || d.uid() != unsafe { libc::geteuid() }
                || d.mode() & 0o022 != 0
            {
                return Err("host-unavailable");
            }
        }
        let bin = target.join("bin/ashlr");
        let m = fs::symlink_metadata(&bin).map_err(|_| "host-unavailable")?;
        if !m.is_file()
            || m.file_type().is_symlink()
            || fs::canonicalize(&bin).ok().as_ref() != Some(&bin)
            || m.nlink() != 1
            || m.uid() != unsafe { libc::geteuid() }
            || m.mode() & 0o022 != 0
            || m.mode() & 0o111 == 0
        {
            return Err("host-unavailable");
        }
        let now = fs::symlink_metadata(&pointer).map_err(|_| "host-unavailable")?;
        if named.dev() != now.dev()
            || named.ino() != now.ino()
            || fs::read_link(&pointer).ok().as_ref() != Some(&target)
        {
            return Err("host-unavailable");
        }
        Ok(bin)
    }
    fn launch(
        stage: &Stage,
        verb: HostVerb,
    ) -> Result<
        (
            ashlr_desktop::child_reaper::ReapOnDrop,
            std::process::ChildStdout,
        ),
        &'static str,
    > {
        if !policy::stage_id(&stage.id) {
            return Err("host-unavailable");
        }
        let home = crate::fleet_ops::home_dir().ok_or("host-unavailable")?;
        launch_at(&home, stage, verb)
    }
    fn approved_consumer_stage_exists(home: &std::path::Path) -> bool {
        fs::read_dir(home.join(".ashlr/updates/consumer-staging"))
            .into_iter()
            .flatten()
            .flatten()
            .any(|entry| {
                entry.file_name().to_str()
                    .and_then(|name| name.strip_prefix("upgrade-"))
                    .is_some_and(policy::stage_id)
                    && entry.path().join("approval.json").is_file()
                    && !entry.path().join("consumer-attempt.json").exists()
                    && !entry.path().join("approval-closed.json").exists()
            })
    }

    fn retry_approved_consumer(home: &std::path::Path) -> Result<bool, &'static str> {
        if !approved_consumer_stage_exists(home) {
            return Ok(false);
        }
        let bin = current_cli(home)?;
        let path_env = crate::fleet_ops::resolve_cli(home).map_err(|_| "host-unavailable")?.path_env;
        let status = Command::new(bin)
            .args(["desktop", "update", "retry-approved"])
            .env_clear()
            .envs(crate::fleet_ops::base_env(home, &path_env))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|_| "host-unavailable")?;
        Ok(status.code() == Some(75))
    }
    fn launch_at(
        home: &std::path::Path,
        stage: &Stage,
        verb: HostVerb,
    ) -> Result<
        (
            ashlr_desktop::child_reaper::ReapOnDrop,
            std::process::ChildStdout,
        ),
        &'static str,
    > {
        if !policy::stage_id(&stage.id) {
            return Err("host-unavailable");
        }
        let bin = current_cli(home)?;
        let mut cmd = Command::new(&bin);
        cmd.args([
            "desktop-update",
            verb.as_str(),
            "--stage",
            &stage.id,
            "--json",
        ]);
        cmd.env_clear()
            .envs(crate::fleet_ops::base_env(&home, &stage.path_env))
            .env(
                "PHANTOM_NATIVE_UPDATE_INTERLOCK",
                "phantom.desktop-update-interlock.v1",
            );
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = ashlr_desktop::child_reaper::ReapOnDrop::new(
            cmd.spawn().map_err(|_| "host-unavailable")?,
        );
        let stdout = child.stdout.take().ok_or("host-unavailable")?;
        let fd = stdout.as_raw_fd();
        unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFL);
            if flags < 0 || libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) < 0 {
                return Err("host-unavailable");
            }
        }
        Ok((child, stdout))
    }
    // No worker kill: an apply child may own a transaction. Its host protocol has its own finite deadline.
    fn first_result(
        mut child: ashlr_desktop::child_reaper::ReapOnDrop,
        mut pipe: std::process::ChildStdout,
        stage: &Stage,
        budget: Duration,
    ) -> Result<policy::HostResult, &'static str> {
        if budget.is_zero() {
            return Err("host-status-unavailable");
        }
        let deadline = Instant::now() + budget;
        let mut bytes = Vec::new();
        let mut block = [0u8; 4096];
        loop {
            if Instant::now() >= deadline {
                return Err("host-status-unavailable");
            }
            match pipe.read(&mut block) {
                Ok(0) => return Err("host-status-unavailable"),
                Ok(n) => {
                    if bytes.len() + n > ACK_LIMIT {
                        return Err("host-status-unavailable");
                    }
                    bytes.extend_from_slice(&block[..n]);
                    if let Some(end) = bytes.iter().position(|b| *b == b'\n') {
                        let raw = std::str::from_utf8(&bytes[..end])
                            .map_err(|_| "host-status-unavailable")?;
                        let result = policy::host_result(raw, &stage.version)
                            .map_err(|_| "host-status-unavailable")?;
                        // Keep output drained while alive; stdout disappearing must not be mistaken for installation.
                        thread::spawn(move || {
                            let end = Instant::now() + Duration::from_secs(180);
                            loop {
                                match pipe.read(&mut block) {
                                    Ok(0) => break,
                                    Ok(_) => {}
                                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
                                    Err(_) => break,
                                }
                                if child.try_wait().ok().flatten().is_some()
                                    || Instant::now() >= end
                                {
                                    break;
                                }
                                thread::sleep(Duration::from_millis(25));
                            }
                        });
                        return Ok(result);
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
                Err(_) => return Err("host-status-unavailable"),
            }
            if Instant::now() >= deadline {
                return Err("host-status-unavailable");
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
    fn inspected_phase(result: &policy::HostResult) -> Phase {
        if result.state == "applied" {
            Phase::Installed
        } else if policy::ready_to_handoff(result) {
            Phase::WaitingForAppQuit
        } else if matches!(
            result.reason.as_deref(),
            Some("stop-required" | "work-active-or-unknown" | "drain-interlock-unsupported" | "waiting-for-low-activity")
        ) {
            Phase::WaitingForIdle
        } else {
            Phase::AdoptionHeld
        }
    }
    fn should_request_install_exit(inner: &Inner) -> bool {
        inner.state.enabled
            && inner.state.phase == Phase::WaitingForAppQuit
            && inner.stage.is_some()
            && !inner.handoff
    }
    fn inspect(stage: &Stage) -> Result<policy::HostResult, &'static str> {
        let (child, pipe) = launch(stage, HostVerb::Inspect)?;
        first_result(child, pipe, stage, Duration::from_secs(10))
    }
    fn prepare_then_inspect(
        mut call: impl FnMut(HostVerb) -> Result<policy::HostResult, &'static str>,
    ) -> Result<(bool, policy::HostResult), &'static str> {
        let prepared = call(HostVerb::Prepare)?;
        if prepared.state == "blocked" {
            return Ok((false, prepared));
        }
        if !policy::ready_to_handoff(&prepared) {
            return Err("host-status-unavailable");
        }
        Ok((true, call(HostVerb::Inspect)?))
    }
    async fn check_staged_candidate(
        app: &AppHandle,
        updates: &Updates,
        epoch: u64,
        stage: Stage,
        app_bytes: u64,
    ) -> Result<(), &'static str> {
        {
            let mut i = lock(&updates.0);
            if i.epoch != epoch || !i.state.enabled {
                return Err("disabled");
            }
            i.stage = None;
            i.state.version = Some(stage.version.clone());
            i.state.bytes_total = Some(app_bytes);
            i.state.bytes_received = app_bytes;
            i.state.phase = Phase::Staged;
            publish(app, &i);
        }
        let worker = stage.clone();
        let (prepared, checked) = tauri::async_runtime::spawn_blocking(move || {
            prepare_then_inspect(|verb| {
                if verb == HostVerb::Inspect {
                    return inspect(&worker);
                }
                let (child, pipe) = launch(&worker, verb)?;
                first_result(child, pipe, &worker, PREPARE_BUDGET)
            })
        })
        .await
        .map_err(|_| "host-status-unavailable")??;
        // A finished failed install attempt is history, not a fence: forget the
        // stage so the next check downloads a fresh signed stage of the same
        // version instead of holding adoption on update-attempt-already-recorded.
        if matches!(checked.state.as_str(), "rollback-held" | "rolled-back") {
            let home = crate::fleet_ops::home_dir().ok_or("unsafe-stage")?;
            policy::forget_stage(&home, &stage.id).map_err(|_| "unsafe-stage")?;
            return Err("update-attempt-failed");
        }
        let mut i = lock(&updates.0);
        if i.epoch != epoch || !i.state.enabled {
            return Err("disabled");
        }
        i.stage = prepared.then_some(stage);
        i.state.phase = inspected_phase(&checked);
        i.state.reason = checked.reason;
        publish(app, &i);
        Ok(())
    }
    fn retry_idle_stage(inner: &Inner, elapsed: Duration) -> bool {
        inner.state.enabled
            && !inner.checking
            && !inner.handoff
            && inner.stage.is_some()
            && inner.state.phase == Phase::WaitingForIdle
            && elapsed >= Duration::from_secs(30)
    }
    async fn check(app: AppHandle, updates: Updates, epoch: u64, window: Option<Stage>) {
        let result = async {
            if let Some(home) = crate::fleet_ops::home_dir() {
                let pending = tauri::async_runtime::spawn_blocking(move || retry_approved_consumer(&home))
                    .await
                    .map_err(|_| "host-unavailable")??;
                if pending {
                    change(&app, &updates, epoch, Phase::WaitingForIdle, Some("waiting-for-low-activity"));
                    return Ok(());
                }
            }
            if let Some(stage) = window {
                let checked = tauri::async_runtime::spawn_blocking(move || inspect(&stage))
                    .await
                    .map_err(|_| "host-status-unavailable")??;
                return if change(&app, &updates, epoch, inspected_phase(&checked), checked.reason.as_deref()) {
                    Ok(())
                } else {
                    Err("disabled")
                };
            }
            let (key, endpoint, _repository) = trusted_config()?;
            if std::env::consts::ARCH != "aarch64" {
                return Err("unsupported-platform");
            }
            let home = crate::fleet_ops::home_dir().ok_or("unsafe-stage")?;
            let probe_home = home.clone();
            let path_env = tauri::async_runtime::spawn_blocking(move || {
                crate::fleet_ops::resolve_cli(&probe_home)
            })
            .await
            .map_err(|_| "host-unavailable")?
            .map(|cli| cli.path_env)
            .map_err(|_| "host-unavailable")?;
            let current =
                policy::stable_version(env!("CARGO_PKG_VERSION")).ok_or("invalid-manifest")?;
            let mut remembered = None;
            if let Some(id) = policy::remembered_stage(&home).map_err(|_| "unsafe-stage")? {
                let m = policy::reload_compatible_stage(&home, &id, &key)
                    .map_err(|_| "unsafe-stage")?;
                let version = policy::stable_version(m.version()).ok_or("invalid-manifest")?;
                if version >= current {
                    let stage = Stage {
                        id,
                        version: m.version().to_owned(),
                        path_env: path_env.clone(),
                    };
                    if version > current {
                        remembered = Some((stage, m));
                    } else {
                        let st = stage.clone();
                        let checked = tauri::async_runtime::spawn_blocking(move || inspect(&st))
                            .await
                            .map_err(|_| "host-status-unavailable")??;
                        if checked.state == "applied" {
                            {
                                let mut i = lock(&updates.0);
                                if i.epoch != epoch || !i.state.enabled {
                                    return Err("disabled");
                                }
                                i.state.version = Some(stage.version);
                                i.state.bytes_total = Some(m.app_bytes());
                                i.state.bytes_received = m.app_bytes();
                            }
                            change(
                                &app,
                                &updates,
                                epoch,
                                Phase::Installed,
                                checked.reason.as_deref(),
                            );
                        }
                    }
                }
                // Old/equal unattempted stages are history, never a downgrade or a discovery fence.
            }
            let client = client()?;
            let manifest = discovery(&client, &endpoint, &key).await?;
            let next = policy::stable_version(manifest.version()).ok_or("invalid-manifest")?;
            if next <= current && remembered.is_some() {
                return Err("signed-release-regression");
            }
            if next <= current {
                let prior = lock(&updates.0).state.phase.clone();
                change(
                    &app,
                    &updates,
                    epoch,
                    if prior == Phase::Installed {
                        Phase::Current
                    } else {
                        Phase::Idle
                    },
                    Some("no-update"),
                );
                return Ok(());
            }
            if let Some((stage, prior)) = remembered {
                let prior_version =
                    policy::stable_version(&stage.version).ok_or("invalid-manifest")?;
                if next < prior_version {
                    return Err("signed-release-regression");
                }
                if next == prior_version {
                    if manifest.digest != prior.digest {
                        return Err("signed-release-conflict");
                    }
                    return check_staged_candidate(&app, &updates, epoch, stage, prior.app_bytes())
                        .await;
                }
            }
            {
                let mut i = lock(&updates.0);
                if i.epoch != epoch || !i.state.enabled {
                    return Err("disabled");
                }
                i.state.version = Some(manifest.version().to_owned());
                i.state.bytes_total = Some(manifest.app_bytes());
                i.state.bytes_received = 0;
            }
            if !change(&app, &updates, epoch, Phase::Downloading, None) {
                return Err("disabled");
            }
            let bytes = fetch(
                &client,
                manifest.app_url(),
                manifest.app_bytes(),
                &app,
                &updates,
                epoch,
            )
            .await?;
            let home = crate::fleet_ops::home_dir().ok_or("unsafe-stage")?;
            {
                let i = lock(&updates.0);
                if i.epoch != epoch || !i.state.enabled {
                    return Err("disabled");
                }
            }
            let id = policy::persist_stage(&home, &manifest, &bytes, &key)
                .map_err(|_| "unsafe-stage")?;
            policy::remember_stage(&home, &id).map_err(|_| "unsafe-stage")?;
            let stage = Stage {
                id,
                version: manifest.version().to_owned(),
                path_env,
            };
            check_staged_candidate(&app, &updates, epoch, stage, manifest.app_bytes()).await
        }
        .await;
        let exit = {
            let mut i = lock(&updates.0);
            if i.epoch != epoch {
                return;
            }
            i.checking = false;
            i.abort = None;
            if i.state.enabled {
                if let Err(reason) = result {
                    i.state.phase = if reason == "uncommissioned-key" {
                        Phase::Uncommissioned
                    } else {
                        Phase::Failed
                    };
                    i.state.reason = Some(reason.to_owned());
                }
                publish(&app, &i);
            }
            should_request_install_exit(&i)
        };
        if exit {
            let handle = app.clone();
            if tauri::async_runtime::spawn_blocking(move || handoff_on_quit(&handle, Some(epoch)))
                .await
                .unwrap_or(false)
            {
                app.exit(0);
            }
        }
    }
    pub fn start(app: &AppHandle, enabled: bool) {
        let mut state = UpdateState::default();
        state.enabled = enabled;
        if !enabled {
            state.phase = Phase::Disabled;
            state.reason = None;
        }
        let updates = Updates(Arc::new(Mutex::new(Inner {
            state,
            epoch: 0,
            checking: false,
            stage: None,
            handoff: false,
            abort: None,
        })));
        app.manage(updates.clone());
        let h = app.clone();
        app.listen(policy::REQUEST_EVENT, move |e| {
            if policy::status_request(e.payload()) {
                refresh(&h)
            }
        });
        refresh(app);
        let handle = app.clone();
        thread::spawn(move || {
            let wall = || {
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
            };
            let mut checked = wall();
            let mut polled = checked;
            loop {
                thread::sleep(POLL_INTERVAL);
                if handle
                    .try_state::<crate::AppState>()
                    .is_some_and(|s| s.exiting.load(std::sync::atomic::Ordering::SeqCst))
                {
                    break;
                }
                let now = wall();
                let retry_stage = handle.try_state::<Updates>().is_some_and(|updates| {
                    retry_idle_stage(&lock(&updates.0), now.saturating_sub(checked))
                });
                let retry_consumer = now.saturating_sub(checked) >= Duration::from_secs(30)
                    && crate::fleet_ops::home_dir().is_some_and(|home| approved_consumer_stage_exists(&home));
                if retry_consumer || retry_stage || check_due(checked, polled, now) {
                    refresh(&handle);
                    checked = now;
                }
                polled = now;
            }
        });
    }
    fn preference_transition(i: &mut Inner, enabled: bool) {
        if i.state.enabled != enabled {
            i.epoch += 1;
            if let Some(abort) = i.abort.take() {
                abort.abort();
            }
            i.checking = false;
            i.state.enabled = enabled;
            i.state.phase = if enabled {
                if i.stage.is_some() {
                    Phase::Staged
                } else {
                    Phase::Checking
                }
            } else {
                Phase::Disabled
            };
            i.state.reason = None;
        }
    }
    pub fn preference(app: &AppHandle, enabled: bool, saved: bool) {
        let Some(updates) = app.try_state::<Updates>() else {
            return;
        };
        let mut i = lock(&updates.0);
        preference_transition(&mut i, enabled);
        if !saved {
            i.state.phase = Phase::AdoptionHeld;
            i.state.reason = Some("preference-save-failed".into());
        }
        publish(app, &i);
        drop(i);
        if enabled && saved {
            refresh(app)
        }
    }
    pub fn refresh(app: &AppHandle) {
        let Some(updates) = app.try_state::<Updates>() else {
            return;
        };
        let mut i = lock(&updates.0);
        publish(app, &i);
        if !i.state.enabled || i.checking || i.handoff {
            return;
        }
        let window = (i.state.phase == Phase::WaitingForIdle
            && i.state.reason.as_deref() == Some("waiting-for-low-activity"))
        .then(|| i.stage.clone())
        .flatten();
        i.checking = true;
        i.state.phase = Phase::Checking;
        i.state.reason = None;
        let epoch = i.epoch;
        let (abort, registration) = futures_util::future::AbortHandle::new_pair();
        i.abort = Some(abort);
        publish(app, &i);
        drop(i);
        let h = app.clone();
        let u = updates.inner().clone();
        tauri::async_runtime::spawn(async move {
            let _ = futures_util::future::Abortable::new(check(h, u, epoch, window), registration).await;
        });
    }
    fn quit_sequence(
        mut call: impl FnMut(bool, Duration) -> Result<policy::HostResult, &'static str>,
        budget: Duration,
    ) -> Result<policy::HostResult, &'static str> {
        if budget.is_zero() {
            return Err("host-status-unavailable");
        }
        let deadline = Instant::now() + budget;
        let checked = call(false, deadline.saturating_duration_since(Instant::now()))?;
        if !policy::ready_to_handoff(&checked) {
            return Ok(checked);
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("host-status-unavailable");
        }
        call(true, remaining)
    }
    /// One fresh idle admission and parent ACK share ≤10 seconds; normal Quit always proceeds.
    pub fn normal_quit(app: &AppHandle) {
        handoff_on_quit(app, None);
    }
    fn handoff_on_quit(app: &AppHandle, automatic_epoch: Option<u64>) -> bool {
        let Some(updates) = app.try_state::<Updates>() else {
            return false;
        };
        let stage = {
            let mut i = lock(&updates.0);
            if automatic_epoch.is_some_and(|epoch| epoch != i.epoch || !should_request_install_exit(&i))
                || !i.state.enabled
                || i.handoff
                || !matches!(
                    i.state.phase,
                    Phase::WaitingForAppQuit | Phase::WaitingForIdle | Phase::AdoptionHeld
                )
                || i.state.reason.as_deref() == Some("preference-save-failed")
            {
                return false;
            }
            let Some(stage) = i.stage.clone() else { return false };
            i.handoff = true;
            stage
        };
        let result = quit_sequence(
            |apply, budget| {
                let started = Instant::now();
                let verb = if apply {
                    HostVerb::Apply
                } else {
                    HostVerb::Inspect
                };
                let (child, pipe) = launch(&stage, verb)?;
                first_result(
                    child,
                    pipe,
                    &stage,
                    budget.saturating_sub(started.elapsed()),
                )
            },
            Duration::from_secs(10),
        );
        let mut i = lock(&updates.0);
        if automatic_epoch.is_some_and(|epoch| epoch != i.epoch || !i.state.enabled) {
            return false;
        }
        let acknowledged = matches!(&result, Ok(r) if r.state == "waiting-native-exit");
        i.handoff = acknowledged;
        match result {
            Ok(r) if r.state == "waiting-native-exit" => {
                i.state.phase = Phase::Installing;
                i.state.reason = Some("native-exit-acknowledged".into());
            }
            Ok(r) => {
                i.state.phase = inspected_phase(&r);
                i.state.reason = r.reason;
            }
            Err(reason) => {
                i.state.phase = Phase::AdoptionHeld;
                i.state.reason = Some(reason.to_owned());
            }
        }
        publish(app, &i);
        acknowledged
    }
    #[cfg(test)]
    mod tests {
        use super::*;
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        fn scratch() -> PathBuf {
            let home = std::env::temp_dir().join(format!(
                "phantom-runtime-test-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            fs::DirBuilder::new().mode(0o700).create(&home).unwrap();
            fs::canonicalize(home).unwrap()
        }
        #[test]
        fn retries_only_an_idle_wait_with_a_stage_and_no_inflight_handoff() {
            let mut i = Inner {
                state: UpdateState {
                    phase: Phase::WaitingForIdle,
                    ..Default::default()
                },
                epoch: 0,
                checking: false,
                stage: Some(Stage {
                    id: "a".repeat(32),
                    version: "3.30.76".into(),
                    path_env: "/usr/bin:/bin".into(),
                }),
                handoff: false,
                abort: None,
            };
            assert!(!retry_idle_stage(&i, Duration::from_secs(29)));
            assert!(retry_idle_stage(&i, Duration::from_secs(30)));
            i.handoff = true;
            assert!(!retry_idle_stage(&i, Duration::from_secs(30)));
            i.handoff = false;
            i.state.phase = Phase::AdoptionHeld;
            assert!(!retry_idle_stage(&i, Duration::from_secs(30)));
        }
        #[test]
        fn preference_cancels_old_future_and_cannot_fabricate_a_stage() {
            let (abort, registration) = futures_util::future::AbortHandle::new_pair();
            let mut i = Inner {
                state: UpdateState {
                    phase: Phase::Downloading,
                    ..Default::default()
                },
                epoch: 0,
                checking: true,
                stage: None,
                handoff: false,
                abort: Some(abort),
            };
            preference_transition(&mut i, false);
            assert_eq!(i.state.phase, Phase::Disabled);
            assert_eq!(i.epoch, 1);
            assert!(!i.checking);
            assert!(futures_util::future::Abortable::new(
                std::future::pending::<()>(),
                registration
            )
            .is_aborted());
            preference_transition(&mut i, true);
            assert_eq!(i.state.phase, Phase::Checking);
            assert_eq!(i.epoch, 2);
            i.stage = Some(Stage {
                id: "a".repeat(32),
                version: "3.25.2".into(),
                path_env: "/usr/bin:/bin".into(),
            });
            preference_transition(&mut i, false);
            preference_transition(&mut i, true);
            assert_eq!(i.state.phase, Phase::Staged);
            assert!(!should_request_install_exit(&i));
            i.state.phase = Phase::WaitingForAppQuit;
            assert!(should_request_install_exit(&i));
            i.handoff = true;
            assert!(!should_request_install_exit(&i));
            i.handoff = false;
            i.stage = None;
            assert!(!should_request_install_exit(&i));
        }
        #[test]
        fn idle_and_authority_holds_are_distinct() {
            let mut r = policy::HostResult {
                schema: "phantom-desktop-update-result/v1".into(),
                state: "blocked".into(),
                version: Some("3.25.2".into()),
                reason: Some("stop-required".into()),
                requires_reapproval: false,
            };
            assert_eq!(inspected_phase(&r), Phase::WaitingForIdle);
            r.reason = Some("work-active-or-unknown".into());
            assert_eq!(inspected_phase(&r), Phase::WaitingForIdle);
            r.reason = Some("waiting-for-low-activity".into());
            assert_eq!(inspected_phase(&r), Phase::WaitingForIdle);
            r.reason = Some("owned-pause-cap-expired".into());
            assert_eq!(inspected_phase(&r), Phase::AdoptionHeld);
            r.reason = Some("authority-reapproval-required".into());
            assert_eq!(inspected_phase(&r), Phase::AdoptionHeld);
        }
        fn result(state: &str, reason: Option<&str>) -> policy::HostResult {
            policy::HostResult {
                schema: "phantom-desktop-update-result/v1".into(),
                state: state.into(),
                version: Some("3.25.3".into()),
                reason: reason.map(str::to_owned),
                requires_reapproval: reason == Some("grant-unavailable"),
            }
        }
        #[test]
        fn staged_pair_requires_prepare_before_idle_inspection() {
            let mut calls = Vec::new();
            let (prepared, held) = prepare_then_inspect(|verb| {
                calls.push(verb);
                Ok(match verb {
                    HostVerb::Prepare => result("ready", None),
                    HostVerb::Inspect => result("blocked", Some("work-active-or-unknown")),
                    HostVerb::Apply => panic!("staging cannot apply"),
                })
            })
            .unwrap();
            assert_eq!(calls, [HostVerb::Prepare, HostVerb::Inspect]);
            assert!(prepared);
            assert_eq!(inspected_phase(&held), Phase::WaitingForIdle);
        }
        #[test]
        fn unprepared_pair_cannot_reach_idle_inspection() {
            let (prepared, held) = prepare_then_inspect(|verb| {
                assert_eq!(verb, HostVerb::Prepare);
                Ok(result("blocked", Some("artifact-mismatch")))
            })
            .unwrap();
            assert!(!prepared);
            assert_eq!(held.reason.as_deref(), Some("artifact-mismatch"));
            assert!(prepare_then_inspect(|verb| {
                assert_eq!(verb, HostVerb::Prepare);
                Ok(result("waiting-native-exit", None))
            })
            .is_err());
        }
        #[test]
        fn quit_rechecks_idle_once_and_only_then_requests_parent_ack() {
            let mut calls = Vec::new();
            let r = quit_sequence(
                |apply, budget| {
                    calls.push((apply, budget));
                    Ok(if apply {
                        result("waiting-native-exit", None)
                    } else {
                        result("ready", None)
                    })
                },
                Duration::from_millis(100),
            )
            .unwrap();
            assert_eq!(r.state, "waiting-native-exit");
            assert_eq!(calls.len(), 2);
            assert!(!calls[0].0);
            assert!(calls[1].0);
            assert!(calls[1].1 <= calls[0].1);
        }
        #[test]
        fn quit_does_not_apply_expired_unknown_or_busy_admission() {
            for reason in [
                "grant-unavailable",
                "work-active-or-unknown",
                "authority-reapproval-required",
            ] {
                let mut calls = 0;
                let r = quit_sequence(
                    |apply, _| {
                        assert!(!apply);
                        calls += 1;
                        Ok(result("blocked", Some(reason)))
                    },
                    Duration::from_millis(100),
                )
                .unwrap();
                assert_eq!(calls, 1);
                assert_eq!(r.state, "blocked");
                assert_ne!(inspected_phase(&r), Phase::WaitingForAppQuit);
            }
        }
        #[test]
        fn delayed_preflight_cannot_gain_a_second_ack_budget() {
            let mut calls = 0;
            let r = quit_sequence(
                |apply, _| {
                    assert!(!apply);
                    calls += 1;
                    thread::sleep(Duration::from_millis(5));
                    Ok(result("ready", None))
                },
                Duration::from_millis(1),
            );
            assert!(r.is_err());
            assert_eq!(calls, 1);
        }
        #[test]
        fn exact_owned_current_launcher_is_required() {
            let home = scratch();
            let base = home.join(".local/share/ashlr");
            let release = base.join("releases").join("a".repeat(40));
            fs::create_dir_all(release.join("bin")).unwrap();
            let bin = release.join("bin/ashlr");
            fs::write(&bin, b"test-only never executed").unwrap();
            fs::set_permissions(&bin, fs::Permissions::from_mode(0o700)).unwrap();
            std::os::unix::fs::symlink(&release, base.join("current")).unwrap();
            assert_eq!(current_cli(&home).unwrap(), bin);
            fs::set_permissions(&bin, fs::Permissions::from_mode(0o722)).unwrap();
            assert!(current_cli(&home).is_err());
            fs::set_permissions(&bin, fs::Permissions::from_mode(0o700)).unwrap();
            fs::remove_file(&bin).unwrap();
            std::os::unix::fs::symlink("/usr/bin/true", &bin).unwrap();
            assert!(current_cli(&home).is_err());
            fs::remove_dir_all(home).unwrap();
        }
        #[test]
        fn unrelated_or_non_symlink_pointer_is_refused() {
            let home = scratch();
            let base = home.join(".local/share/ashlr");
            fs::create_dir_all(&base).unwrap();
            std::os::unix::fs::symlink("/tmp/unrelated", base.join("current")).unwrap();
            assert!(current_cli(&home).is_err());
            fs::remove_file(base.join("current")).unwrap();
            fs::create_dir(base.join("current")).unwrap();
            assert!(current_cli(&home).is_err());
            fs::remove_dir_all(home).unwrap();
        }
        #[test]
        fn exact_owned_env_node_launcher_uses_only_resolved_path() {
            let home = scratch();
            let path = std::env::var("PATH").unwrap();
            let node = Command::new("node")
                .env_clear()
                .env("PATH", &path)
                .env("HOME", &home)
                .args(["--print", "process.execPath"])
                .output()
                .unwrap();
            assert!(node.status.success());
            let node = PathBuf::from(String::from_utf8(node.stdout).unwrap().trim());
            assert!(node.is_absolute());
            let base = home.join(".local/share/ashlr");
            let release = base.join("releases").join("a".repeat(40));
            fs::create_dir_all(release.join("bin")).unwrap();
            let bin = release.join("bin/ashlr");
            fs::write(&bin,b"#!/usr/bin/env node\nif (!process.argv[1].includes('/releases/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/bin/ashlr') || process.argv[2] !== 'desktop-update' || process.argv[3] !== 'inspect') process.exit(47); process.stdout.write(JSON.stringify({schema:'phantom-desktop-update-result/v1',state:'ready',version:'3.25.2',reason:null,requiresReapproval:false})+'\\n');\n").unwrap();
            fs::set_permissions(&bin, fs::Permissions::from_mode(0o700)).unwrap();
            std::os::unix::fs::symlink(&release, base.join("current")).unwrap();
            let stage = Stage {
                id: "a".repeat(32),
                version: "3.25.2".into(),
                path_env: format!("{}:/usr/bin:/bin", node.parent().unwrap().display()),
            };
            let (child, pipe) = launch_at(&home, &stage, HostVerb::Inspect).unwrap();
            assert!(policy::ready_to_handoff(
                &first_result(child, pipe, &stage, Duration::from_secs(2)).unwrap()
            ));
            fs::remove_dir_all(home).unwrap();
        }
        #[test]
        fn real_pipe_ack_is_typed_and_not_installation() {
            let stage = Stage {
                id: "a".repeat(32),
                version: "3.25.2".into(),
                path_env: "/usr/bin:/bin".into(),
            };
            let raw = r#"{"schema":"phantom-desktop-update-result/v1","state":"waiting-native-exit","version":"3.25.2","reason":null,"requiresReapproval":false}"#;
            let mut child = Command::new("/usr/bin/printf")
                .args(["%s\n", raw])
                .stdout(Stdio::piped())
                .spawn()
                .unwrap();
            let pipe = child.stdout.take().unwrap();
            let r = first_result(
                ashlr_desktop::child_reaper::ReapOnDrop::new(child),
                pipe,
                &stage,
                Duration::from_secs(1),
            )
            .unwrap();
            assert_eq!(r.state, "waiting-native-exit");
            assert!(!policy::ready_to_handoff(&r));
        }
    }
}
#[cfg(target_os = "macos")]
pub(crate) use platform::current_cli;
#[cfg(target_os = "macos")]
pub use platform::{normal_quit, preference, start};
#[cfg(not(target_os = "macos"))]
pub fn start(_: &tauri::AppHandle, _: bool) {}
#[cfg(not(target_os = "macos"))]
pub fn preference(_: &tauri::AppHandle, _: bool, _: bool) {}
#[cfg(not(target_os = "macos"))]
pub fn normal_quit(_: &tauri::AppHandle) {}
