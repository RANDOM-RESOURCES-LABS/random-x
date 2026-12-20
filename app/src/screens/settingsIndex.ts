import type { SettingsSection } from "../nav";

export interface SettingsIndexEntry {
  id: string;
  section: SettingsSection;
  title: string;
  keywords: string[];
}

export const SECTION_LABELS: Record<SettingsSection, string> = {
  general: "General",
  appearance: "Appearance",
  shortcuts: "Shortcuts",
  data: "Data",
  notifications: "Notifications",
  models: "Models",
  sessions: "Sessions",
  environment: "Environment",
  permissions: "Permissions",
  engine: "Engine & safety",
  connectors: "Connectors",
  plugins: "Plugins",
  skills: "Skills",
  browser: "Browser",
  machines: "Machines",
  remote: "Remote control",
  about: "About",
};

export const SETTINGS_INDEX: readonly SettingsIndexEntry[] = [
  // Engine & safety
  {
    id: "engine-helper-model",
    section: "engine",
    title: "Helper model",
    keywords: ["suggestions", "commit message", "completions", "cheap", "fast", "gemini"],
  },
  {
    id: "engine-auto-compact",
    section: "engine",
    title: "Compact long sessions by themselves",
    keywords: ["compact", "context", "summary", "window", "long"],
  },
  {
    id: "engine-background-compact",
    section: "engine",
    title: "Prepare the checkpoint early",
    keywords: ["background", "compact", "summary", "precompute"],
  },
  { id: "engine-compact-at", section: "engine", title: "Compact at", keywords: ["percent", "threshold", "context"] },
  {
    id: "engine-prepare-at",
    section: "engine",
    title: "Start preparing at",
    keywords: ["percent", "background", "summary"],
  },
  { id: "engine-max-steps", section: "engine", title: "Steps per turn", keywords: ["steps", "limit", "loop", "tools"] },
  {
    id: "gateway-status",
    section: "engine",
    title: "Sandbox on this computer",
    keywords: ["sandbox", "seatbelt", "bubblewrap", "isolation"],
  },
  {
    id: "gateway-network",
    section: "engine",
    title: "Network for agent commands",
    keywords: ["network", "egress", "internet", "firewall", "gateway"],
  },
  {
    id: "gateway-subagents",
    section: "engine",
    title: "Network for helper agents",
    keywords: ["subagent", "helper", "network"],
  },
  {
    id: "gateway-allow",
    section: "engine",
    title: "Allowed sites",
    keywords: ["allowlist", "hosts", "domains", "network"],
  },
  { id: "gateway-deny", section: "engine", title: "Always blocked", keywords: ["blocklist", "deny", "hosts"] },
  {
    id: "gateway-secret-folders",
    section: "engine",
    title: "Folders commands can never read",
    keywords: ["secrets", "ssh", "keys", "aws"],
  },
  {
    id: "gateway-sandbox",
    section: "engine",
    title: "Where agent commands run",
    keywords: ["sandbox", "isolation", "commands", "container", "docker"],
  },
  {
    id: "gateway-timeout",
    section: "engine",
    title: "Time limit per command",
    keywords: ["timeout", "command", "shell"],
  },
  {
    id: "gateway-projects",
    section: "engine",
    title: "Sites allowed for one project",
    keywords: ["project", "allow", "hosts"],
  },
  {
    id: "gateway-recent",
    section: "engine",
    title: "Recent network requests",
    keywords: ["audit", "log", "network", "blocked"],
  },
  {
    id: "engine-locks",
    section: "engine",
    title: "Files being changed now",
    keywords: ["locks", "conflicts", "agents", "parallel"],
  },
  {
    id: "engine-otlp",
    section: "engine",
    title: "Send traces to a collector",
    keywords: ["opentelemetry", "otlp", "tracing", "tokens", "latency"],
  },
  // General
  {
    id: "layout-preset",
    section: "general",
    title: "Interface layout",
    keywords: ["knowledge", "software", "engineering", "simple", "workbench", "layout"],
  },
  { id: "send-key", section: "general", title: "Sending a message", keywords: ["enter", "return", "shift", "send"] },
  {
    id: "follow-up",
    section: "general",
    title: "A message sent while the agent works",
    keywords: ["steer", "queue", "busy", "follow-up"],
  },
  {
    id: "keep-awake",
    section: "general",
    title: "Keep this computer awake while a session works",
    keywords: ["sleep", "power", "caffeinate", "awake"],
  },
  {
    id: "keep-in-tray",
    section: "general",
    title: "Keep RANDOM in the menu bar",
    keywords: ["tray", "menu bar", "close", "hide"],
  },
  { id: "check-updates", section: "general", title: "Updates", keywords: ["version", "update", "cli", "auto"] },
  {
    id: "updates-github-token",
    section: "general",
    title: "GitHub access for updates",
    keywords: ["token", "github", "keychain", "release", "private"],
  },
  { id: "data-export", section: "data", title: "Export sessions", keywords: ["backup", "json", "transcript"] },
  {
    id: "data-prune-archived",
    section: "data",
    title: "Delete old archived sessions",
    keywords: ["prune", "cleanup", "archive", "days"],
  },
  {
    id: "data-clear-local",
    section: "data",
    title: "Delete local app data",
    keywords: ["reset", "clear", "settings", "local"],
  },
  { id: "env-secrets", section: "environment", title: "Host-scoped secrets", keywords: ["secret", "token", "env"] },
  {
    id: "env-variables",
    section: "environment",
    title: "Environment variables",
    keywords: ["env", "var", "variables"],
  },
  { id: "browser-open-links", section: "browser", title: "Open links in", keywords: ["links", "browser", "default"] },
  { id: "browser-downloads", section: "browser", title: "Download folder", keywords: ["download", "files", "folder"] },
  { id: "browser-history", section: "browser", title: "Browsing history", keywords: ["history", "clear", "cookies"] },
  {
    id: "browser-sites",
    section: "browser",
    title: "Sites the browser agent may use",
    keywords: ["sites", "allow", "block", "domains"],
  },

  // Appearance
  {
    id: "theme-follow-system",
    section: "appearance",
    title: "Follow the system's light and dark",
    keywords: ["dark mode", "light mode", "auto", "system", "night", "theme"],
  },
  {
    id: "theme",
    section: "appearance",
    title: "Theme",
    keywords: ["look", "colour", "color", "dark", "light", "dusk"],
  },
  { id: "accent", section: "appearance", title: "Accent colour", keywords: ["color", "highlight", "swatch"] },
  {
    id: "background",
    section: "appearance",
    title: "Chat background",
    keywords: ["paper", "grid", "rain", "waves", "stars", "night sky", "fireflies", "embers", "wallpaper"],
  },
  {
    id: "moving-background",
    section: "appearance",
    title: "Moving background",
    keywords: ["animation", "animated", "motion", "still", "battery"],
  },
  {
    id: "reduce-motion",
    section: "appearance",
    title: "Reduce motion",
    keywords: ["animation", "accessibility", "motion sickness", "calm", "still"],
  },
  { id: "messages", section: "appearance", title: "Message style", keywords: ["bubbles", "flat"] },
  { id: "appearance-font", section: "appearance", title: "Font", keywords: ["typography", "system", "mono"] },
  { id: "appearance-font-size", section: "appearance", title: "Font size", keywords: ["text", "px", "scale"] },
  { id: "appearance-contrast", section: "appearance", title: "Contrast", keywords: ["accessibility", "strong"] },
  {
    id: "shortcuts-list",
    section: "shortcuts",
    title: "Keyboard shortcuts",
    keywords: ["keys", "hotkeys", "bindings"],
  },
  {
    id: "user-picture",
    section: "appearance",
    title: "Your picture",
    keywords: ["avatar", "photo", "name", "initials"],
  },
  { id: "agent-pictures", section: "appearance", title: "Agent pictures", keywords: ["avatar", "assistant", "photo"] },

  // Notifications
  {
    id: "notify-permission",
    section: "notifications",
    title: "System notifications",
    keywords: ["banner", "os", "alert"],
  },
  { id: "notify-approval", section: "notifications", title: "Ask for approval", keywords: ["permission", "prompt"] },
  { id: "notify-question", section: "notifications", title: "Ask a question", keywords: ["form", "reply"] },
  {
    id: "notify-done",
    section: "notifications",
    title: "Session finishes",
    keywords: ["complete", "finished", "failed"],
  },
  { id: "notify-sound", section: "notifications", title: "Sound", keywords: ["audio", "chime"] },
  { id: "notify-badge", section: "notifications", title: "Badge count", keywords: ["dock", "taskbar", "waiting"] },
  { id: "notify-bounce", section: "notifications", title: "Bounce icon", keywords: ["dock", "flash", "taskbar"] },

  // Models
  {
    id: "model-routing",
    section: "models",
    title: "Model routing",
    keywords: ["orchestrator", "executor", "visual", "quick", "agents"],
  },
  { id: "providers", section: "models", title: "Providers and keys", keywords: ["api", "key", "endpoint", "check"] },
  {
    id: "auto-compact",
    section: "models",
    title: "Compact conversations at",
    keywords: ["context", "summary", "threshold"],
  },
  {
    id: "proxy-usage-log",
    section: "models",
    title: "Proxy usage log",
    keywords: ["jsonl", "tokens", "usage", "folder"],
  },

  // Sessions
  { id: "default-agent", section: "sessions", title: "Default agent", keywords: ["auto", "build", "plan"] },
  { id: "default-model", section: "sessions", title: "Default model", keywords: ["provider", "new session"] },
  {
    id: "sessions-suggest-next",
    section: "sessions",
    title: "Suggest a next prompt after the agent replies",
    keywords: ["chip", "next"],
  },
  { id: "steps-detail", section: "sessions", title: "Steps in a conversation", keywords: ["default", "verbose"] },
  {
    id: "thinking-display",
    section: "sessions",
    title: "Thinking display",
    keywords: ["reasoning", "verbose", "folded", "hidden"],
  },
  { id: "verbose-tools", section: "sessions", title: "Verbose tool output", keywords: ["tools", "expand"] },
  { id: "max-stack", section: "sessions", title: "Stacked view limit", keywords: ["stack", "tabs"] },
  { id: "auto-archive", section: "sessions", title: "Archive idle sessions after", keywords: ["days", "cleanup"] },
  {
    id: "sidebar-links",
    section: "sessions",
    title: "Sidebar links at the top",
    keywords: ["sidebar", "menu", "more", "customize", "automations", "agents", "plugins", "projects", "inbox"],
  },
  { id: "sidebar-group", section: "sessions", title: "Group sessions by", keywords: ["folder", "date", "status"] },
  { id: "sidebar-sort", section: "sessions", title: "Sort sessions by", keywords: ["updated", "created", "name"] },
  { id: "sidebar-details", section: "sessions", title: "Show folder and time", keywords: ["sidebar", "details"] },
  { id: "sidebar-empty", section: "sessions", title: "Show empty sections and groups", keywords: ["sidebar", "empty"] },
  { id: "sidebar-hide-temp", section: "sessions", title: "Hide temporary folders", keywords: ["tmp", "sidebar"] },
  {
    id: "sidebar-status-labels",
    section: "sessions",
    title: "Label sessions by status",
    keywords: ["blocked", "done", "review"],
  },
  { id: "archived-sessions", section: "sessions", title: "Archived sessions", keywords: ["restore", "unarchive"] },
  { id: "hidden-folders", section: "sessions", title: "Hidden folders", keywords: ["sidebar", "hide", "path"] },
  {
    id: "voice-mode",
    section: "sessions",
    title: "Voice mode",
    keywords: ["voice", "speak", "listen", "hands-free", "orb"],
  },
  {
    id: "voice-silence",
    section: "sessions",
    title: "Send after silence",
    keywords: ["voice", "pause", "turn", "send"],
  },
  {
    id: "voice-read-back",
    section: "sessions",
    title: "Read agent replies back",
    keywords: ["voice", "read back", "tts", "speak"],
  },
  {
    id: "voice-language",
    section: "sessions",
    title: "Voice language",
    keywords: ["voice", "language", "recognition"],
  },
  {
    id: "voice-realtime",
    section: "sessions",
    title: "Realtime voice",
    keywords: ["voice", "realtime", "gemini", "live"],
  },
  {
    id: "branch-prefix",
    section: "sessions",
    title: "Worktree branch prefix",
    keywords: ["git", "worktree", "branch", "prefix"],
  },
  {
    id: "workspaces",
    section: "sessions",
    title: "Workspaces",
    keywords: ["workspace", "project", "group", "named"],
  },

  // Permissions
  {
    id: "default-mode",
    section: "permissions",
    title: "Default permission mode",
    keywords: ["ask", "auto", "readonly", "project"],
  },
  { id: "trusted-folders", section: "permissions", title: "Trusted folders", keywords: ["trust", "security"] },
  { id: "saved-rules", section: "permissions", title: "Saved approval rules", keywords: ["allow", "deny", "forget"] },
  {
    id: "engine-capabilities",
    section: "permissions",
    title: "Engine capabilities and safety",
    keywords: ["flags", "experimental"],
  },

  // Connectors, Plugins, Skills, Machines, About
  {
    id: "connectors-list",
    section: "connectors",
    title: "External services and MCP connectors",
    keywords: ["mcp", "tools", "oauth", "scope"],
  },
  {
    id: "connectors-library",
    section: "connectors",
    title: "Free & open-source connectors",
    keywords: ["library", "github", "mcp", "install"],
  },
  { id: "plugins-list", section: "plugins", title: "Connected plugins", keywords: ["plugin", "addon"] },
  {
    id: "plugins-built-in",
    section: "plugins",
    title: "Included with the app",
    keywords: ["built in", "artifacts", "screenshots", "peers", "memory"],
  },
  { id: "plugins-library", section: "plugins", title: "Plugin library", keywords: ["library", "plugin", "json"] },
  {
    id: "skills-auto-connect",
    section: "skills",
    title: "Auto-connect matching workflow skills",
    keywords: ["skill", "workflow"],
  },
  { id: "skills-list", section: "skills", title: "Available skills", keywords: ["skill", "search", "scope"] },
  { id: "skills-library", section: "skills", title: "Skill library", keywords: ["library", "install", "skill"] },
  {
    id: "machines-list",
    section: "machines",
    title: "Connected machines",
    keywords: ["server", "remote", "local", "fleet", "password"],
  },
  {
    id: "remote-on",
    section: "remote",
    title: "Remote control",
    keywords: ["phone", "remote", "tailscale", "pair", "mobile", "device"],
  },
  { id: "remote-share-new", section: "remote", title: "Share new sessions", keywords: ["phone", "remote", "share"] },
  { id: "about-version", section: "about", title: "Version and engine", keywords: ["version", "opencode", "release"] },
  { id: "about-whats-new", section: "about", title: "What's new", keywords: ["changelog", "notes", "release"] },
];

export function searchSettings(query: string): SettingsIndexEntry[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  return SETTINGS_INDEX.filter((entry) => {
    const haystack = `${entry.title} ${entry.keywords.join(" ")}`.toLowerCase();
    return words.every((w) => haystack.includes(w));
  });
}
