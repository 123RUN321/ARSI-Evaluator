import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { selectedCli } from "./runtimes/shared/assets/selected-cli.mjs";

const [entry, ...args] = process.argv.slice(2);
const { prompt, attachmentPaths } = JSON.parse(readFileSync(0, "utf8"));
// A task starting with '/' must still be submitted as a prompt, not a CLI command.
const task = prompt.trimStart().startsWith("/") ? "Task:\n\n" + prompt : prompt;
const command = selectedCli(import.meta.dirname, entry);
const cliArgs = [...args, ...attachmentPaths.map(path => "--attach=" + path), "--prompt=" + task];
if (!command.native) {
  process.argv = [process.execPath, ...command.prefix, ...cliArgs];
  await import(pathToFileURL(command.entry).href);
} else {
  const child = spawn(command.executable, [...command.prefix, ...cliArgs], { stdio: ["ignore", "inherit", "inherit"], windowsHide: true });
  const terminate = () => child.kill("SIGTERM");
  process.once("SIGTERM", terminate);
  try {
    process.exitCode = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", code => resolve(code ?? 1));
    });
  } finally { process.removeListener("SIGTERM", terminate); }
}
