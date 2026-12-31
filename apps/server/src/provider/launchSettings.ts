import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import type {
  ProviderInstanceEnvironment,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const CLOUD_LOGIN = "CLAUDE_CODE_USE_(?:ANTHROPIC_\\w+|BEDROCK|FOUNDRY|GATEWAY\\w*|MANTLE|VERTEX)";
const CLOUD_LOGIN_VARIABLE = new RegExp(`^${CLOUD_LOGIN}$`, "i");

// The names Claude Code reads a login, an endpoint or a cloud provider from.
const LOGIN_VARIABLE = new RegExp(
  `^(?:${[
    "ANTHROPIC_(?:[A-Z]+_)*(?:API_KEY|AUTH_TOKEN|BASE_URL|IDENTITY_TOKEN|IDENTITY_TOKEN_FILE)",
    "ANTHROPIC_(?:CONFIG_DIR|CUSTOM_HEADERS|ENVIRONMENT_KEY|FEDERATION_RULE_ID|ORGANIZATION_ID)",
    "ANTHROPIC_(?:PROFILE|SERVICE_ACCOUNT_ID|UNIX_SOCKET|WORKSPACE_ID)",
    "AWS_BEARER_TOKEN_BEDROCK",
    "CLAUDE_\\w*OAUTH\\w*",
    "CLAUDE_CODE_(?:ACCOUNT_UUID|API_BASE_URL|API_KEY_FILE_DESCRIPTOR|HOST_AUTH_ENV_VAR)",
    "CLAUDE_CODE_(?:HOST_CREDS_FILE|ORGANIZATION_UUID|SESSION_ACCESS_TOKEN|SESSION_IDENTITY_TOKEN)",
    "CLAUDE_CODE_(?:USER_EMAIL|WEBSOCKET_AUTH_FILE_DESCRIPTOR)",
    CLOUD_LOGIN,
  ].join("|")})$`,
  "i",
);
const HOME_VARIABLE = /^(?:CLAUDE_CONFIG_DIR|CLAUDE_SECURESTORAGE_CONFIG_DIR|HOME|USERPROFILE)$/i;

const isLoginVariable = (name: string) => LOGIN_VARIABLE.test(name);
const choosesAccount = (name: string) => isLoginVariable(name) || HOME_VARIABLE.test(name);

/** The first variable that could sign a session in elsewhere. An empty one signs in nowhere. */
export const loginVariableIn = (environment: ProviderInstanceEnvironment | undefined) =>
  environment?.find(
    ({ name, value, valueRedacted }) =>
      isLoginVariable(name) && (value !== "" || valueRedacted === true),
  )?.name;

/** Whether Claude Code signs in through a cloud provider, whose own variables pick the account. */
export const usesCloudLogin = (environment: NodeJS.ProcessEnv) =>
  Object.entries(environment).some(
    ([name, value]) => CLOUD_LOGIN_VARIABLE.test(name) && value !== undefined && value !== "",
  );

/** The account's login and home variables, and every other variable from the launch settings. */
export const carryLaunchEnvironment = <Variable extends { readonly name: string }>(
  account: ReadonlyArray<Variable>,
  launch: ReadonlyArray<Variable>,
) => {
  const belongsToAccount = ({ name }: Variable) => choosesAccount(name);
  return [
    ...launch.filter((variable) => !belongsToAccount(variable)),
    ...account.filter(belongsToAccount),
  ];
};

const LOGIN_SETTING =
  /^(?:apiKeyHelper|awsAuthRefresh|awsCredentialExport|gcpAuthRefresh|forceLogin\w+)$/;

interface ClaudeSettingsFile {
  readonly env?: Record<string, unknown>;
}

const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

const decodeSettingsFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

/**
 * The key in a Claude Code settings file that would choose the login or the config folder; none
 * when the text is not a settings file.
 */
export const loginSettingInText = (text: string): Option.Option<string | undefined> =>
  Option.map(
    decodeSettingsFile(text),
    (settings) =>
      (isRecord(settings.env) ? Object.keys(settings.env) : []).find(choosesAccount) ??
      Object.keys(settings).find((key) => LOGIN_SETTING.test(key)),
  );

export const withoutLoginSettings = <Settings extends ClaudeSettingsFile>(
  settings: Settings | undefined,
): Settings | undefined =>
  settings &&
  ({
    ...Object.fromEntries(Object.entries(settings).filter(([key]) => !LOGIN_SETTING.test(key))),
    ...(settings.env && {
      env: Object.fromEntries(
        Object.entries(settings.env).filter(([name]) => !choosesAccount(name)),
      ),
    }),
  } as Settings);

type InstanceSettings = Pick<ServerSettings, "providerInstances">;

const instanceConfig = ({ providerInstances }: InstanceSettings, instanceId: ProviderInstanceId) =>
  Object.hasOwn(providerInstances, instanceId) ? providerInstances[instanceId] : undefined;

/** The default instance runs without a settings entry of its own. */
export const isClaudeInstance = (settings: InstanceSettings, instanceId: ProviderInstanceId) =>
  (instanceConfig(settings, instanceId)?.driver ?? instanceId) === "claudeAgent";

/**
 * The instance whose launch settings a thread's session on `instanceId` uses. `skipped` says why
 * the one an account move remembered was passed over.
 */
export function resolveLaunchInstance(
  settings: InstanceSettings,
  {
    providerInstanceId,
    launchInstanceId,
  }: Pick<OrchestrationV2AppThread, "providerInstanceId" | "launchInstanceId">,
  instanceId = providerInstanceId,
): { readonly instanceId: ProviderInstanceId; readonly skipped?: string } {
  if (
    launchInstanceId === undefined ||
    launchInstanceId === instanceId ||
    providerInstanceId !== instanceId
  ) {
    return { instanceId };
  }
  if (!isClaudeInstance(settings, launchInstanceId)) {
    return { instanceId, skipped: "it was deleted" };
  }
  return { instanceId: launchInstanceId };
}
