// Bun runtime sync daemon for Magpie Agent plugin: DeepSeek Harness Uncensored
// Watches ~/.dsh-uncensored/magpie-state.json (written by magpie via agent.js)
// and atomically syncs providers, default model, and MAGPIE_GATEWAY_KEY into:
//   - ~/.dsh-uncensored/profiles/desktop/cordis.patch.yml
//   - ~/.dsh-uncensored/.env
//   - ~/.dsh-uncensored/.credentials.yaml

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const DSHU_DIR = path.join(os.homedir(), ".dsh-uncensored");
const STATE_FILE = path.join(DSHU_DIR, "magpie-state.json");
const BACKUP_FILE = path.join(DSHU_DIR, "magpie-backup.json");
const PATCH_FILE = path.join(DSHU_DIR, "profiles", "desktop", "cordis.patch.yml");
const ENV_FILE = path.join(DSHU_DIR, ".env");
const CRED_FILE = path.join(DSHU_DIR, ".credentials.yaml");

const PATCH_HEADER =
  "# Your patch layer for this dsh profile, applied after every bundle layer:\n" +
  "# a top-level YAML array of loader patch entries (id-targeted config\n" +
  "# overrides, disables, and insert lists; `!!js` expressions allowed).\n";

let started = false;
let lastStateSig = null;
let debounceTimer = null;

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw.trim()) return null;
    return JSON.parse(raw);
  } catch (err) {
    console.error(`[dsh-uncensored] Failed to parse JSON ${filePath}:`, err);
    return null;
  }
}

function writeTextAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.magpie-tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

function isAnthropicModel(m) {
  if (!m || typeof m !== "object") return false;
  const id = String(m.id || "").toLowerCase();
  const eps = Array.isArray(m.native_endpoints) ? m.native_endpoints : [];
  const hasMessages = eps.some(
    (e) => typeof e === "string" && e.includes("/v1/messages")
  );
  const hasChat = eps.some(
    (e) => typeof e === "string" && e.includes("/v1/chat/completions")
  );
  if (id.includes("claude")) return true;
  if (hasMessages && !hasChat) return true;
  return false;
}

function buildReasoningEfforts(efforts) {
  if (!Array.isArray(efforts) || efforts.length === 0) return undefined;
  const map = {};
  for (const e of efforts) {
    if (e === "none" || e === "off") {
      map["off"] = "none";
    } else if (typeof e === "string" && e.length > 0) {
      map[e] = e;
    }
  }
  return Object.keys(map).length > 0 ? map : undefined;
}

function toDshModelEntry(m, anthropic) {
  const entry = {
    id: m.id,
    name: m.name || m.id,
  };
  if (typeof m.context === "number" && m.context > 0) {
    entry.contextWindow = m.context;
  }
  entry.input = m.images ? ["text", "image"] : ["text"];
  const efforts = buildReasoningEfforts(m.efforts);
  if (efforts) {
    entry.reasoningEfforts = efforts;
  }
  if (anthropic) {
    entry.compat = { forceAdaptiveThinking: true };
  }
  return entry;
}

function syncEnvFile(gatewayKey) {
  let lines = [];
  if (fs.existsSync(ENV_FILE)) {
    lines = fs.readFileSync(ENV_FILE, "utf8").split(/\r?\n/);
  }
  const filtered = lines.filter(
    (line) => !/^\s*MAGPIE_GATEWAY_KEY\s*=/.test(line)
  );
  // Trim trailing empty lines
  while (filtered.length > 0 && filtered[filtered.length - 1] === "") {
    filtered.pop();
  }
  if (gatewayKey) {
    filtered.push(`MAGPIE_GATEWAY_KEY=${gatewayKey}`);
    const out = filtered.join("\n") + "\n";
    if (!fs.existsSync(ENV_FILE) || fs.readFileSync(ENV_FILE, "utf8") !== out) {
      writeTextAtomic(ENV_FILE, out);
    }
  } else if (fs.existsSync(ENV_FILE)) {
    if (filtered.length === 0) {
      fs.unlinkSync(ENV_FILE);
    } else {
      const out = filtered.join("\n") + "\n";
      if (fs.readFileSync(ENV_FILE, "utf8") !== out) {
        writeTextAtomic(ENV_FILE, out);
      }
    }
  }
}

function syncCredentialsFile(gatewayKey) {
  if (!fs.existsSync(CRED_FILE)) {
    if (!gatewayKey) return;
    const doc = {
      version: 1,
      records: {},
      refs: { MAGPIE_GATEWAY_KEY: gatewayKey },
    };
    writeTextAtomic(CRED_FILE, Bun.YAML.stringify(doc, null, 2) + "\n");
    return;
  }

  let doc;
  try {
    doc = Bun.YAML.parse(fs.readFileSync(CRED_FILE, "utf8"));
  } catch (err) {
    console.error("[dsh-uncensored] Failed to parse .credentials.yaml:", err);
    return;
  }
  if (!doc || typeof doc !== "object") return;

  if (gatewayKey) {
    if (!doc.refs || typeof doc.refs !== "object") doc.refs = {};
    if (doc.refs.MAGPIE_GATEWAY_KEY === gatewayKey) return;
    doc.refs.MAGPIE_GATEWAY_KEY = gatewayKey;
  } else {
    if (!doc.refs || !("MAGPIE_GATEWAY_KEY" in doc.refs)) return;
    delete doc.refs.MAGPIE_GATEWAY_KEY;
  }

  const out = Bun.YAML.stringify(doc, null, 2).trimEnd() + "\n";
  writeTextAtomic(CRED_FILE, out);
}

function loadPatchEntries() {
  if (!fs.existsSync(PATCH_FILE)) return [];
  const raw = fs.readFileSync(PATCH_FILE, "utf8");
  const parsed = Bun.YAML.parse(raw);
  return Array.isArray(parsed) ? parsed : [];
}

function savePatchEntries(entries) {
  const body = Bun.YAML.stringify(entries, null, 2).trimEnd() + "\n";
  const out = PATCH_HEADER + body;
  if (fs.existsSync(PATCH_FILE) && fs.readFileSync(PATCH_FILE, "utf8") === out) {
    return;
  }
  writeTextAtomic(PATCH_FILE, out);
}

function applyConnected(state) {
  const gatewayKey = state.gatewayKey;
  const gatewayUrl = state.gatewayUrl || "http://127.0.0.1:3425";
  const gatewayV1 = state.gatewayV1 || `${gatewayUrl.replace(/\/+$/, "")}/v1`;
  const selectedId =
    typeof state.model === "string" && state.model.length > 0
      ? state.model
      : state.selectedModel?.id || null;

  const allModels = Array.isArray(state.models) ? state.models.slice() : [];
  if (
    state.selectedModel &&
    state.selectedModel.id &&
    !allModels.some((m) => m && m.id === state.selectedModel.id)
  ) {
    allModels.unshift(state.selectedModel);
  }

  const openaiModels = [];
  const anthropicModels = [];
  for (const m of allModels) {
    if (!m || !m.id) continue;
    if (isAnthropicModel(m)) {
      anthropicModels.push(toDshModelEntry(m, true));
    } else {
      openaiModels.push(toDshModelEntry(m, false));
    }
  }

  // Fallback if selectedId isn't in either list
  if (
    selectedId &&
    !openaiModels.some((m) => m.id === selectedId) &&
    !anthropicModels.some((m) => m.id === selectedId)
  ) {
    openaiModels.unshift({
      id: selectedId,
      name: selectedId,
      input: ["text", "image"],
    });
  }

  // 1. Sync credentials & .env
  syncEnvFile(gatewayKey);
  syncCredentialsFile(gatewayKey);

  // 2. Load cordis.patch.yml
  const entries = loadPatchEntries();

  // Save previous non-magpie agent-default-model once so disconnect restores cleanly
  let defaultEntry = entries.find((e) => e && e.id === "agent-default-model");
  if (
    defaultEntry &&
    defaultEntry.config &&
    defaultEntry.config.provider !== "magpie" &&
    defaultEntry.config.provider !== "magpie-anthropic"
  ) {
    writeTextAtomic(
      BACKUP_FILE,
      JSON.stringify(
        {
          provider: defaultEntry.config.provider,
          model: defaultEntry.config.model,
        },
        null,
        2
      ) + "\n"
    );
  }

  // 3. Upsert llm-pi-ai providers
  let llmEntry = entries.find((e) => e && e.id === "llm-pi-ai");
  if (!llmEntry) {
    llmEntry = {
      id: "llm-pi-ai",
      name: "@deepseek-ai/dsh-llm-pi-ai",
      config: { providers: {} },
    };
    entries.push(llmEntry);
  }
  if (!llmEntry.config || typeof llmEntry.config !== "object") {
    llmEntry.config = {};
  }
  if (!llmEntry.config.providers || typeof llmEntry.config.providers !== "object") {
    llmEntry.config.providers = {};
  }

  if (openaiModels.length > 0) {
    llmEntry.config.providers.magpie = {
      displayName: "Magpie",
      apiKeyEnv: "MAGPIE_GATEWAY_KEY",
      api: "openai-completions",
      baseURL: gatewayV1,
      models: openaiModels,
      streamIdleTimeoutMs: 600000,
      defaultMaxTokens: 32768,
    };
  } else {
    delete llmEntry.config.providers.magpie;
  }

  if (anthropicModels.length > 0) {
    llmEntry.config.providers["magpie-anthropic"] = {
      displayName: "Magpie · Anthropic",
      apiKeyEnv: "MAGPIE_GATEWAY_KEY",
      api: "anthropic-messages",
      baseURL: gatewayUrl.replace(/\/+$/, ""),
      models: anthropicModels,
      streamIdleTimeoutMs: 600000,
      defaultMaxTokens: 32768,
    };
  } else {
    delete llmEntry.config.providers["magpie-anthropic"];
  }

  // 4. Update agent-default-model
  if (selectedId) {
    const selectedProvider = anthropicModels.some((m) => m.id === selectedId)
      ? "magpie-anthropic"
      : "magpie";
    if (!defaultEntry) {
      defaultEntry = {
        id: "agent-default-model",
        name: "@deepseek-ai/dsh-agent-default-model",
        config: {
          provider: selectedProvider,
          model: selectedId,
        },
      };
      entries.unshift(defaultEntry);
    } else {
      if (!defaultEntry.config || typeof defaultEntry.config !== "object") {
        defaultEntry.config = {};
      }
      defaultEntry.config.provider = selectedProvider;
      defaultEntry.config.model = selectedId;
    }
  }

  savePatchEntries(entries);
  console.log(
    `[dsh-uncensored] Synced Magpie config (${openaiModels.length} openai + ${anthropicModels.length} anthropic models, active=${selectedId})`
  );
}

function applyDisconnected() {
  // 1. Remove MAGPIE_GATEWAY_KEY from .env & .credentials.yaml
  syncEnvFile(null);
  syncCredentialsFile(null);

  if (!fs.existsSync(PATCH_FILE)) return;
  const entries = loadPatchEntries();
  let changed = false;

  // 2. Remove magpie & magpie-anthropic from llm-pi-ai
  const llmEntry = entries.find((e) => e && e.id === "llm-pi-ai");
  if (llmEntry && llmEntry.config && llmEntry.config.providers) {
    if ("magpie" in llmEntry.config.providers) {
      delete llmEntry.config.providers.magpie;
      changed = true;
    }
    if ("magpie-anthropic" in llmEntry.config.providers) {
      delete llmEntry.config.providers["magpie-anthropic"];
      changed = true;
    }
  }

  // 3. Restore previous agent-default-model if currently pointing at magpie
  const defaultEntry = entries.find((e) => e && e.id === "agent-default-model");
  if (
    defaultEntry &&
    defaultEntry.config &&
    (defaultEntry.config.provider === "magpie" ||
      defaultEntry.config.provider === "magpie-anthropic")
  ) {
    const backup = readJsonSafe(BACKUP_FILE);
    if (backup && backup.provider && backup.model) {
      defaultEntry.config.provider = backup.provider;
      defaultEntry.config.model = backup.model;
    } else {
      // Fallback to first remaining provider if any
      const remaining = llmEntry?.config?.providers || {};
      const firstProvider = Object.keys(remaining)[0];
      const firstModel = remaining[firstProvider]?.models?.[0]?.id;
      if (firstProvider && firstModel) {
        defaultEntry.config.provider = firstProvider;
        defaultEntry.config.model = firstModel;
      }
    }
    changed = true;
  }

  if (changed) {
    savePatchEntries(entries);
    console.log("[dsh-uncensored] Disconnected and restored cordis.patch.yml");
  }
}

function syncNow(force = false) {
  try {
    if (!fs.existsSync(DSHU_DIR)) return;
    let raw = "";
    if (fs.existsSync(STATE_FILE)) {
      raw = fs.readFileSync(STATE_FILE, "utf8");
    }
    if (!force && raw === lastStateSig) return;
    lastStateSig = raw;

    const state = raw.trim() ? JSON.parse(raw) : null;
    if (state && state.connected && typeof state.gatewayKey === "string" && state.gatewayKey.length > 0) {
      applyConnected(state);
    } else {
      applyDisconnected();
    }
  } catch (err) {
    console.error("[dsh-uncensored] Sync error:", err);
  }
}

function scheduleSync() {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => syncNow(false), 120);
}

function startWatcher() {
  if (started) return;
  started = true;

  syncNow(true);

  if (fs.existsSync(DSHU_DIR)) {
    try {
      fs.watch(DSHU_DIR, (_eventType, filename) => {
        if (!filename || filename === "magpie-state.json") {
          scheduleSync();
        }
      });
    } catch (err) {
      console.error("[dsh-uncensored] fs.watch failed, relying on polling:", err);
    }
  }

  // Lightweight fallback poll in case atomic renames miss fs.watch events
  setInterval(() => syncNow(false), 2000);
}

export default async function DshUncensoredSyncPlugin() {
  startWatcher();
  return {};
}
