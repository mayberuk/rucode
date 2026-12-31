import { readLinkAddress } from "@t3tools/client-runtime/link-address";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ServerConfig } from "@t3tools/contracts/server";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";

import { configuredHostedAppUrl } from "../../hostedPairing";
import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironmentScope } from "../../state/session";
import { Input } from "../ui/input";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function LinkAddressRow({
  environmentId,
  serverConfig,
}: {
  readonly environmentId: EnvironmentId;
  readonly serverConfig: Pick<ServerConfig, "environment" | "managedPolicy" | "settings">;
}) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const canWrite = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [invalid, setInvalid] = useState(false);
  const errorId = useId();
  const saved = serverConfig.settings.linkAddress;
  const policy = serverConfig.managedPolicy;
  if (serverConfig.environment.capabilities.linkAddress !== true) return null;

  const save = (input: HTMLInputElement) => {
    const address = readLinkAddress(input.value);
    setInvalid(address === null);
    if (address === null) return;
    input.value = address;
    if (address === saved) return;
    updateSettings(
      { linkAddress: address },
      {
        onFailed: () => {
          input.value = saved;
        },
      },
    );
  };

  return (
    <SettingsRow
      title={searchableSetting("link-address").title}
      description={gt`Thread and prompt links you copy open at this address. Leave empty to use the web app's own address, or ${{ address: "app.t3.codes" }} from the desktop app.`}
      managed={
        policy !== undefined && isManagedSettingPath(policy, "linkAddress")
          ? gt`Managed by ${{ organization: policy.organization }}.`
          : undefined
      }
      status={
        invalid ? (
          <p id={errorId} role="alert" className="text-destructive-foreground">
            <T>Enter a web address, such as https://machine.example.com.</T>
          </p>
        ) : null
      }
      resetAction={
        canWrite && saved !== "" ? (
          <SettingResetButton
            ariaLabel={gt`Clear the link address`}
            onClick={() => updateSettings({ linkAddress: "" })}
          />
        ) : null
      }
      control={
        <Input
          key={`${environmentId}:${saved}`}
          className="w-full sm:w-72"
          type="url"
          inputMode="url"
          aria-label={gt`Link address`}
          aria-invalid={invalid}
          aria-describedby={invalid ? errorId : undefined}
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          dir="ltr"
          disabled={!canWrite}
          placeholder={configuredHostedAppUrl()}
          defaultValue={saved}
          onKeyDown={commitNumberFieldOnEnter}
          onBlur={(event) => save(event.target)}
        />
      }
    />
  );
}
