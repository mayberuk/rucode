import { readLinkAddress } from "@t3tools/client-runtime/link-address";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  AuthAccessWriteScope,
  type EnvironmentId,
  isManagedSettingPath,
  type ServerConfig,
} from "@t3tools/contracts";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { T, useGT, useMessages } from "gt-react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";

export function LinkAddressSection({
  environmentId,
  connected,
  config,
}: {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly config: ServerConfig;
}) {
  const gt = useGT();
  const messages = useMessages();
  const canWrite = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "link address update",
    reportFailure: false,
  });
  if (config.environment.capabilities.linkAddress !== true) return null;
  const saved = config.settings.linkAddress;
  const policy = config.managedPolicy;
  const managed = policy !== undefined && isManagedSettingPath(policy, "linkAddress");

  const save = async (text: string) => {
    const linkAddress = readLinkAddress(text);
    if (linkAddress === null) {
      Dialog.alert(
        gt`Not a web address`,
        gt`Enter a web address, such as https://machine.example.com.`,
        [
          { text: gt`Cancel`, style: "cancel" },
          { text: gt`Try again`, onPress: () => edit(text) },
        ],
      );
      return;
    }
    if (linkAddress === saved) return;
    const result = await updateSettings({ environmentId, input: { patch: { linkAddress } } });
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`Could not save the link address`,
      errorDisplayMessage(squashAtomCommandFailure(result), messages) ?? undefined,
    );
  };
  const edit = (initialValue: string) =>
    void Dialog.prompt({
      title: gt`Link address`,
      message: gt`Leave empty to use ${{ address: "app.t3.codes" }}.`,
      initialValue,
      confirmText: gt`Save`,
      onConfirm: (text) => void save(text),
    });

  return (
    <SettingsSection title={gt`Copied links`}>
      <SettingsActionRow
        icon="link"
        label={gt`Link address`}
        description={saved || DEFAULT_HOSTED_APP_URL}
        disabled={!connected || !canWrite || managed}
        onPress={() => edit(saved)}
      />
      <Text className="px-4 pb-3 text-sm text-foreground-muted">
        {managed ? (
          gt`Managed by ${{ organization: policy.organization }}.`
        ) : (
          <T>
            Thread and prompt links you copy open at this address, whichever app you copy them from.
          </T>
        )}
      </Text>
    </SettingsSection>
  );
}
