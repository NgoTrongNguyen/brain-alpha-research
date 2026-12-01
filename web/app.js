const el = (id) => document.getElementById(id);
const form = el("run-form");
const email = el("email");
const password = el("password");
const rememberEmail = el("remember-email");
const target = el("target");
const autoSubmit = el("auto-submit");
const goodOnly = el("good-only");
const complexity = el("complexity");
const complexityLabels = { auto: "Tự động", compact: "Gọn", balanced: "Cân bằng", deep: "Sâu" };
const complexityKey = "alpha-research.complexity";
let remoteSetup = false;
let dashboardState;
let editingProfile = false;
let configuredTelegram;
let openSettingsOnLoad = new URLSearchParams(location.search).get("telegram") === "setup";
el("telegram").addEventListener("change", () => {
  if (!remoteSetup) el("telegram-fields").hidden = !el("telegram").checked;
});
const submitButton = el("start-run");
const stopButton = el("stop-run");
const logBox = el("terminal");
const logLines = el("terminal-lines");
const copyButton = el("copy-log");
const emailKey = "alpha-research.email";
let currentPhase = "idle";
let requesting = false;
let lines = [];
let copyTimer;

try {
  const savedComplexity = localStorage.getItem(complexityKey);
  if (Object.hasOwn(complexityLabels, savedComplexity)) complexity.value = savedComplexity;
  const savedEmail = localStorage.getItem(emailKey);
  if (savedEmail) {
    email.value = savedEmail;
    rememberEmail.checked = true;
  }
} catch {}
complexity.addEventListener("change", () => {
  try { localStorage.setItem(complexityKey, complexity.value); } catch {}
});

function remember() {
  try {
    if (rememberEmail.checked && email.value.trim()) localStorage.setItem(emailKey, email.value.trim());
    else localStorage.removeItem(emailKey);
  } catch {}
}
rememberEmail.addEventListener("change", remember);
email.addEventListener("change", remember);

function setPasswordVisible(visible) {
  password.type = visible ? "text" : "password";
  el("show-password").textContent = visible ? "Ẩn" : "Hiện";
  el("show-password").setAttribute("aria-pressed", String(visible));
}
el("show-password").addEventListener("click", () => setPasswordVisible(password.type === "password"));

function describeTarget() {
  const selected = target.value !== "";
  el("new-target").disabled = !selected;
  if (!selected) el("new-target").checked = false;
  const targetNote = selected
    ? (autoSubmit.checked ? "Mục tiêu đếm Alpha được BRAIN xác nhận đã nộp." : "Mục tiêu đếm Alpha mới được xác nhận đạt chuẩn.")
    : "Bỏ trống mục tiêu để chạy theo số mô phỏng mỗi đợt.";
  const draftNote = autoSubmit.checked ? " Tự nộp áp dụng cả cho bản nháp có sẵn nếu BRAIN xác nhận đạt chuẩn." : "";
  el("target-note").textContent = targetNote + draftNote + (goodOnly.checked ? " Dùng grade BRAIN trả trước khi nộp. Kết quả OS được theo dõi sau khi nộp." : "");
}
target.addEventListener("input", describeTarget);
autoSubmit.addEventListener("change", describeTarget);
goodOnly.addEventListener("change", describeTarget);
describeTarget();

function showError(message = "") {
  const output = el("profile-screen").hidden ? el("form-error") : el("profile-error");
  output.textContent = message;
  output.hidden = !message;
}

let telegramChallenge = "";
function resetTelegramPairing() {
  telegramChallenge = "";
  el("telegram-pairing").hidden = true;
  el("telegram-pairing-code").value = "";
  el("telegram-bot-link").removeAttribute("href");
  el("telegram-pairing-status").textContent = "";
  el("get-chat-id").textContent = "Lấy Chat ID sau khi gửi /start";
}
el("bot-token").addEventListener("input", () => {
  resetTelegramPairing();
});
el("get-chat-id").addEventListener("click", async () => {
  const button = el("get-chat-id");
  const botToken = el("bot-token").value.trim();
  const challenge = telegramChallenge;
  button.disabled = true;
  showError();
  try {
    const res = await fetch("/api/telegram-chat", { method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({botToken, challenge}) });
    const data = await res.json();
    if (botToken !== el("bot-token").value.trim() || challenge !== telegramChallenge) return;
    if (!res.ok) throw new Error(data.error);
    if (data.chatId) {
      el("chat-id").value = data.chatId;
      resetTelegramPairing();
    } else if (data.challenge) {
      telegramChallenge = data.challenge;
      const link = el("telegram-bot-link");
      link.textContent = "@" + data.botUsername;
      link.href = "https://t.me/" + data.botUsername + "?start=" + telegramChallenge;
      el("telegram-pairing-code").value = telegramChallenge;
      el("telegram-pairing").hidden = false;
      button.textContent = "Xác nhận Chat ID";
    } else if (data.waiting) {
      el("telegram-pairing-status").textContent = "Chưa nhận được mã. Gửi mã ở trên vào chat với bot rồi bấm xác nhận lại.";
    }
  } catch (error) { showError(error.message); }
  finally { button.disabled = el("disable-telegram").checked; }
});

function updateButtons() {
  const running = currentPhase === "running" || currentPhase === "stopping";
  el("account-fields").disabled = running || requesting;
  el("run-fields").disabled = running || requesting;
  submitButton.disabled = running || requesting;
  stopButton.disabled = currentPhase !== "running" || requesting;
  el("open-profile").disabled = running || requesting;
  el("save-profile").disabled = running || requesting;
  el("cancel-profile").disabled = requesting;
}

function renderAccountFlow(state) {
  remoteSetup = Boolean(state.telegramRemoteSetup);
  if (!remoteSetup && el("account-fields").parentElement !== el("legacy-account")) {
    el("legacy-account").append(el("account-fields"));
    el("legacy-telegram").append(el("telegram-fields"));
    el("remember-email-label").hidden = false;
    el("telegram-profile-note").textContent = "Có thể để trống nếu đã đặt biến môi trường Telegram trên máy.";
  }
  const profileVisible = remoteSetup && (!state.profileReady || editingProfile);
  el("profile-screen").hidden = !profileVisible;
  el("workspace").hidden = profileVisible;
  el("open-profile").hidden = !remoteSetup || !state.profileReady || editingProfile;
  el("telegram-option").hidden = remoteSetup && !state.telegramRemote;
  el("telegram-fields").hidden = !remoteSetup && !el("telegram").checked;
  if (remoteSetup && configuredTelegram !== Boolean(state.telegramRemote)) {
    configuredTelegram = Boolean(state.telegramRemote);
    el("telegram").checked = configuredTelegram;
  }
  el("profile-title").textContent = editingProfile ? "Cài đặt tài khoản" : "Đăng nhập BRAIN";
  el("save-profile").textContent = editingProfile ? "Lưu thay đổi" : "Đăng nhập và lưu";
  el("cancel-profile").hidden = !editingProfile;
  el("disable-telegram-label").hidden = !editingProfile || !state.telegramRemote;
  password.required = !editingProfile;
  password.placeholder = editingProfile ? "Để trống để giữ mật khẩu đã lưu" : "";
  el("bot-token").placeholder = editingProfile && state.telegramRemote ? "Để trống để giữ token đã lưu" : "";
}

function renderState(state) {
  dashboardState = state;
  currentPhase = state.phase;
  renderAccountFlow(state);
  if (openSettingsOnLoad) {
    openSettingsOnLoad = false;
    if (remoteSetup && state.profileReady && !["running", "stopping"].includes(state.phase)) el("open-profile").click();
  }
  const titles = {
    idle: "Sẵn sàng", running: "Đang chạy", stopping: "Đang dừng",
    stopped: "Đã dừng", finished: "Đã kết thúc", failed: "Gặp lỗi",
  };
  el("run-status").dataset.phase = state.phase;
  el("phase-label").textContent = titles[state.phase] ?? "Sẵn sàng";
  const goal = state.progress;
  let label = state.options?.target ? `Mục tiêu ${state.options.target} Alpha` : "Không đặt mục tiêu";
  if (goal) label = `${goal.current}/${goal.target} ${state.options?.autoSubmit ? "đã nộp" : "đạt chuẩn"}`;
  if (state.options?.goodOnly) label += " · Good trở lên";
  el("goal-status").textContent = state.options ? label : "Chưa có phiên chạy";
  el("run-context").textContent = state.options
    ? `${state.options.universe} · Delay 1 · ${state.options.parallel} mô phỏng đồng thời · ${complexityLabels[state.options.complexity] ?? "Tự động"}`
    : state.telegramRemote ? "Có thể gửi lệnh qua Telegram." : "Luồng dùng kho Alpha hiện tại.";
  updateButtons();
}

function appendLine(line) {
  lines.push(line);
  const entry = document.createElement("div");
  entry.className = "terminal-line";
  entry.dataset.type = line.type;
  if (line.type === "output") {
    if (/\bSUBMITTABLE\b|Submit ACTIVE/.test(line.text)) entry.dataset.type = "success";
    if (/\bREJECTED\b/.test(line.text)) entry.dataset.type = "rejected";
  }
  entry.textContent = line.text;
  logLines.append(entry);
  if (lines.length > 700) {
    lines.shift();
    logLines.firstElementChild.remove();
  }
}

function finishLogUpdate(follow = false) {
  el("terminal-empty").hidden = lines.length > 0;
  el("log-count").textContent = `${lines.length} dòng`;
  copyButton.disabled = !lines.length;
  if (follow) logBox.scrollTop = logBox.scrollHeight;
}

const events = new EventSource("/api/events");
events.onopen = () => {
  el("connection").dataset.connected = "true";
  el("connection-label").textContent = "Đã kết nối localhost";
};
events.onerror = () => {
  el("connection").dataset.connected = "false";
  el("connection-label").textContent = "Đang kết nối lại";
};
events.addEventListener("snapshot", ({ data }) => {
  const snapshot = JSON.parse(data);
  lines = [];
  logLines.replaceChildren();
  snapshot.lines.forEach(appendLine);
  renderState(snapshot.state);
  finishLogUpdate(true);
});
events.addEventListener("state", ({ data }) => renderState(JSON.parse(data)));
events.addEventListener("line", ({ data }) => {
  const follow = logBox.scrollHeight - logBox.clientHeight - logBox.scrollTop < 36;
  appendLine(JSON.parse(data));
  finishLogUpdate(follow);
});

async function command(path, data) {
  requesting = true;
  showError();
  updateButtons();
  try {
    const result = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
    const answer = await result.json();
    if (!result.ok) throw new Error(answer.error || "Dashboard không xử lý được yêu cầu.");
    return true;
  } catch (error) {
    showError(error instanceof TypeError ? "Không kết nối được với dashboard localhost." : error.message);
    return false;
  } finally {
    requesting = false;
    updateButtons();
  }
}

function clearSecrets() {
  resetTelegramPairing();
  el("bot-token").value = "";
  password.value = "";
  setPasswordVisible(false);
}

function toggleTelegramEdits() {
  const disabled = el("disable-telegram").checked;
  for (const id of ["bot-token", "chat-id", "get-chat-id"]) el(id).disabled = disabled;
  if (disabled) resetTelegramPairing();
}
el("disable-telegram").addEventListener("change", toggleTelegramEdits);

el("open-profile").addEventListener("click", async () => {
  showError();
  try {
    const response = await fetch("/api/profile");
    if (!response.ok) throw new Error("Chưa đọc được cài đặt tài khoản.");
    const data = await response.json();
    clearSecrets();
    email.value = data.email;
    el("chat-id").value = data.chatId;
    el("disable-telegram").checked = false;
    toggleTelegramEdits();
    editingProfile = true;
    renderAccountFlow(dashboardState);
    showError();
    email.focus();
  } catch (error) { showError(error.message); }
});

function closeProfile() {
  clearSecrets();
  editingProfile = false;
  el("disable-telegram").checked = false;
  toggleTelegramEdits();
  renderAccountFlow(dashboardState);
}
el("cancel-profile").addEventListener("click", closeProfile);

el("profile-form").addEventListener("submit", async event => {
  event.preventDefault();
  const accepted = await command("/api/profile", {
    email: email.value.trim(), password: password.value,
    botToken: el("bot-token").value.trim(), chatId: el("chat-id").value.trim(),
    disableTelegram: el("disable-telegram").checked,
  });
  if (accepted) closeProfile();
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  remember();
  const accepted = await command("/api/run", {
    email: email.value.trim(),
    password: password.value,
    universe: el("universe").value,
    target: target.value ? Number(target.value) : null,
    limit: Number(el("limit").value),
    parallel: Number(el("parallel").value),
    complexity: complexity.value,
    waitSeconds: Number(el("wait-seconds").value),
    autoSubmit: autoSubmit.checked,
    goodOnly: goodOnly.checked,
    telegram: el("telegram").checked,
    botToken: !remoteSetup && el("telegram").checked ? el("bot-token").value.trim() : "",
    chatId: !remoteSetup && el("telegram").checked ? el("chat-id").value.trim() : "",
    watch: el("watch").checked,
    newTarget: el("new-target").checked,
  });
  if (accepted) {
    clearSecrets();
  }
});
stopButton.addEventListener("click", () => command("/api/stop", {}));

copyButton.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(lines.map(({ text }) => text).join("\n"));
    copyButton.textContent = "Đã sao chép";
  } catch {
    copyButton.textContent = "Chưa sao chép được";
  }
  clearTimeout(copyTimer);
  copyTimer = setTimeout(() => { copyButton.textContent = "Sao chép log"; }, 1600);
});
