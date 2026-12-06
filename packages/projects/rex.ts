import { setTimeout as delay } from "node:timers/promises";
import { chatTranscript } from "./resume.ts";
import type { Chat, Registry } from "@rwjblue/pi-projects-worker/registry";
import type { RexExec, RexLocation } from "./rex-home.ts";

const inspect = async (exec: RexExec, block: string) =>
  await exec(["block", "inspect", "-s", block, "--json", "--", block]) as RexLocation;

export async function openChat({ exec, chat, anchor, extension, node, cli, agentDir, registryDir,
  sessionDir, begin, get, launch, focus = true, wait = delay, targetSession, label }: {
  exec: RexExec; chat: Chat; anchor?: string | undefined; extension: string; node: string; cli: string; agentDir: string;
  registryDir?: string; sessionDir?: string | undefined;
  begin: Registry["beginOpen"]; get: Registry["get"]; launch: string; focus?: boolean;
  wait?: typeof delay; targetSession?: string | undefined; label?: string;
}) {
  if (chat.mode != null) throw new Error("Retired worker chats cannot be opened. Use pi-projects launch.");
  if (chat.attached) {
    if (!chat.block) throw new Error("This chat is already open outside Rex.");
    const current = await inspect(exec, chat.block);
    const target = anchor && anchor !== chat.block ? await inspect(exec, anchor) : current;
    const elsewhere = target.session_id !== current.session_id;
    if (current.block?.placement === "detached") {
      if (!anchor) throw new Error("Open the dashboard in Rex to reconnect a parked chat.");
      if (elsewhere) throw new Error("Reconnect this parked chat from its own Rex session.");
      await exec(["api", "call", "-s", current.session_id, "session.move_block",
        JSON.stringify({ block_id: chat.block, anchor_block_id: anchor, direction: "horizontal" })]);
      if ((await inspect(exec, chat.block)).block?.placement !== "placed") throw new Error("Rex did not confirm reconnection.");
    }
    await exec(["focus", "-s", current.session_id, "--", chat.block]);
    if (elsewhere) {
      const session = await exec(["session", "inspect", "--json", "--", current.session_id]).catch(() => null) as { label?: string } | null;
      return session?.label
        ? `Selected the chat in Rex session "${session.label}". Switch to that session to continue.`
        : "Selected the chat in another Rex session. Switch to that session to continue.";
    }
    return "Focused the existing chat.";
  }
  if (!anchor && !targetSession) throw new Error("Open Pi in Rex to launch a chat.");
  const server = await exec(["whoami", "--json"]) as { endpoint?: string };
  if (!server.endpoint?.startsWith("unix://")) throw new Error("Chat launch requires a local Rex server.");
  const session = targetSession ?? (await inspect(exec, anchor!)).session_id;
  if (!session) throw new Error("The target Rex session could not be located.");
  const saved = chatTranscript(chat);
  if (!begin(chat.id, launch)) throw new Error("A launch is already pending or the chat is open; inspect Rex before retrying.");

  const env = { PI_PROJECTS_LAUNCH: `${chat.id}:${launch}`, ...(registryDir ? { PI_PROJECTS_DIR: registryDir } : {}) };
  const args = [cli, "--agent-dir", agentDir, "--extension", extension];
  if (sessionDir) args.push("--session-dir", sessionDir);
  args.push("--session", saved);
  let block;
  try {
    const result = await exec(["window", "new", "--json", "-s", session, "-c", chat.cwd,
      "--shell=none", `--focus=${focus}`, ...Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
      label ?? `Pi: ${chat.title}`, "--", node, ...args]) as { block_ids?: string[] };
    block = result.block_ids?.[0];
    if (!block) throw new Error("Rex did not return a pane ID.");
  } catch (err) {
    throw new Error(`Could not verify launch of ${chat.title}. Check Rex and /projects before retrying: ${(err as Error).message}`);
  }
  // Rex can return a pane before Pi has loaded the extension or even if Pi exits.
  // Keep the launch ticket if we cannot confirm the registry claim.
  for (let attempt = 0; attempt <= 20; attempt++) {
    const claimed = get(chat.id);
    if (claimed?.attached && claimed.block === block) return "Opened the chat in Rex.";
    if (attempt < 20) await wait(125);
  }
  throw new Error(`Rex opened a pane for ${chat.title}, but Pi hasn't attached. Check the pane and /projects before retrying.`);
}
