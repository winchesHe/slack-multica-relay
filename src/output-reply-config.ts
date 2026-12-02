import { loadRelayConfig, type RelayConfig } from "./config.js";

export interface OutputReplyConfig extends RelayConfig {
  outputReplyEnabled: boolean;
  pluginInstallationId: string;
  pluginSigningSecret: string;
  pluginHookKey: string;
  slackReplyToken: string;
  slackReplyReadToken: string;
  multicaAppUrl: string;
  multicaWorkspaceSlug?: string;
}

function parseBoolFlag(value: string | undefined, fallback: boolean): boolean {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return fallback;
  if (normalized === "true" || normalized === "1" || normalized === "on")
    return true;
  if (normalized === "false" || normalized === "0" || normalized === "off")
    return false;
  throw new Error("output_reply_not_configured");
}

function parseHttpsUrl(value: string): string {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    url.search
  ) {
    throw new Error("output_reply_not_configured");
  }
  return value.replace(/\/+$/u, "");
}

export function loadOutputReplyConfig(
  env: NodeJS.ProcessEnv = process.env,
): OutputReplyConfig {
  const enabled = parseBoolFlag(env.OUTPUT_REPLY_ENABLED, false);
  if (!enabled) throw new Error("output_reply_disabled");

  const base = loadRelayConfig(env);
  const required = (key: string): string => {
    const value = env[key]?.trim();
    if (!value) throw new Error("output_reply_not_configured");
    return value;
  };

  const pluginSigningSecret = required("MULTICA_PLUGIN_SIGNING_SECRET");
  if (!/^whsec_[a-f0-9]{64}$/iu.test(pluginSigningSecret)) {
    throw new Error("output_reply_not_configured");
  }

  const slackReplyToken =
    env.SLACK_REPLY_TOKEN?.trim() || env.SLACK_USER_TOKEN?.trim();
  if (!slackReplyToken) throw new Error("output_reply_not_configured");

  const slackReplyReadToken =
    env.SLACK_READ_TOKEN?.trim() || slackReplyToken;

  const multicaAppUrl = env.MULTICA_APP_URL?.trim()
    ? parseHttpsUrl(env.MULTICA_APP_URL.trim())
    : base.multicaApiBaseUrl;

  const rawSlug = env.MULTICA_WORKSPACE_SLUG?.trim();
  const multicaWorkspaceSlug =
    rawSlug && /^[a-z0-9][a-z0-9-]{0,63}$/u.test(rawSlug)
      ? rawSlug
      : undefined;

  return {
    ...base,
    outputReplyEnabled: true,
    pluginInstallationId: required("MULTICA_PLUGIN_INSTALLATION_ID"),
    pluginSigningSecret,
    pluginHookKey: env.MULTICA_PLUGIN_HOOK_KEY?.trim() || "slack-run-footer",
    slackReplyToken,
    slackReplyReadToken,
    multicaAppUrl,
    ...(multicaWorkspaceSlug ? { multicaWorkspaceSlug } : {}),
  };
}
