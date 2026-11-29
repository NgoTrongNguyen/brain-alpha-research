import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./telegram-vault.ps1", import.meta.url));

export function windowsRemoteSettings(path) {
  function invoke(action, value) {
    const executable = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const args = ["-NoProfile", "-NonInteractive", "-File", script, "-Action", action];
    if (path) args.push("-ConfigPath", path);
    return new Promise((resolve, reject) => {
      const child = spawn(executable, args, { windowsHide: true, timeout: 10_000, stdio: ["pipe", "pipe", "ignore"] });
      const fail = () => reject(new Error("Không mở được kho cấu hình mã hóa của Windows."));
      let output = "";
      child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
      child.stdin.on("error", fail);
      child.on("error", fail);
      child.on("close", code => {
        if (code !== 0) return fail();
        try { resolve(action === "Load" ? JSON.parse(output) : undefined); }
        catch { fail(); }
      });
      child.stdin.end(value === undefined ? undefined : JSON.stringify(value), "utf8");
    });
  }
  return { load: () => invoke("Load"), save: value => invoke("Save", value) };
}
