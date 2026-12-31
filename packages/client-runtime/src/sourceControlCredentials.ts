import type { SecretReference } from "@t3tools/contracts/secretReference";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import { type M, mSource, msg } from "gt-i18n";

import { deriveProviderSettingsFields } from "./providerSettingsForm.ts";
import {
  isBlankSecretDraft,
  type SecretRequestSource,
  type SecretSettingDraft,
  secretSettingDraft,
  secretSettingDraftValue,
} from "./secretRequest.ts";
import {
  readHostCredentialSettings,
  type SourceControlDefinition,
  sourceControlHostSettingsFields,
  visibleSourceControlHostFields,
} from "./sourceControlClients.ts";

type Settings = Pick<ServerSettings, "sourceControlHosts">;
type CredentialPatch = (latest: Settings) => ServerSettingsPatch;

/** One saved login detail of a forge, edited in its own form: a host's token, or a named field. */
export interface SourceControlCredential {
  readonly id: string;
  readonly label: string;
  readonly description: string | undefined;
  readonly placeholder: string | undefined;
  /** False for plain text, such as an account's email. */
  readonly secret: boolean;
  /** Only a reference or plain text; of a stored secret the client knows just that it is there. */
  readonly saved: string | SecretReference | undefined;
  readonly stored: boolean;
  /** Set when the value is one of a fixed list; `fallback` is the one in use while none is saved. */
  readonly choices?: {
    readonly options: ReadonlyArray<{ readonly value: string; readonly label: string }>;
    readonly fallback: string;
  };
  /** An empty value clears it. Built from the settings as they are when it is sent. */
  readonly patch: (value: string | SecretReference) => CredentialPatch;
}

const savedParts = (value: unknown, secret: boolean) => ({
  saved: isSecretReference(value)
    ? value
    : !secret && typeof value === "string"
      ? value
      : undefined,
  stored: secret && typeof value === "string" && value !== "",
});

export function hostTokenCredential(
  settings: Settings,
  definition: SourceControlDefinition,
  host: string,
  resolve: M = mSource,
): SourceControlCredential {
  const { tokens } = readHostCredentialSettings(settings, definition.kind);
  return {
    id: host,
    label: resolve(msg`${{ host }} token`),
    description: undefined,
    placeholder: undefined,
    secret: true,
    ...savedParts(Object.hasOwn(tokens, host) ? tokens[host] : undefined, true),
    // The whole map; the other tokens' redaction markers keep their values.
    patch: (value) => (latest) => ({
      sourceControlHosts: {
        [definition.kind]: {
          tokens: {
            ...readHostCredentialSettings(latest, definition.kind).tokens,
            [host]: value,
          },
        },
      },
    }),
  };
}

/** The tokens saved for a forge's hosts, or the fields of one that names its own. */
export function sourceControlCredentials(
  settings: Settings,
  definition: SourceControlDefinition,
  resolve: M = mSource,
): ReadonlyArray<SourceControlCredential> {
  if (definition.credentials) {
    return Object.keys(readHostCredentialSettings(settings, definition.kind).tokens)
      .map((host) => hostTokenCredential(settings, definition, host, resolve))
      .filter(isCredentialSet);
  }
  if (!definition.settings) return [];
  const values: Readonly<Record<string, unknown>> =
    settings.sourceControlHosts[definition.kind] ?? {};
  const declared = sourceControlHostSettingsFields(definition.settings);
  const shown = new Set(
    visibleSourceControlHostFields(declared, (key) => {
      const value = values[key];
      return typeof value === "string" ? value : "";
    }).map(({ key }) => key),
  );
  return deriveProviderSettingsFields({ settingsSchema: definition.settings }, undefined, resolve)
    .filter(({ key }) => shown.has(key))
    .map((field) => {
      const secret = field.control === "password";
      return {
        id: field.key,
        label: field.label,
        description: field.description,
        placeholder: field.placeholder,
        secret,
        ...savedParts(values[field.key], secret),
        ...(field.control === "select"
          ? {
              choices: {
                options: field.options ?? [],
                fallback: declared.find(({ key }) => key === field.key)?.defaultValue ?? "",
              },
            }
          : {}),
        patch: (value: string | SecretReference) => () => ({
          sourceControlHosts: { [definition.kind]: { [field.key]: value } },
        }),
      };
    });
}

export const isCredentialSet = ({ saved, stored, choices }: SourceControlCredential): boolean =>
  stored || (saved !== undefined && saved !== "" && saved !== choices?.fallback);

/** What a credential's row shows: never a secret, only where it comes from. */
export function credentialSummary(
  credential: SourceControlCredential,
  secretProviders: ServerSettings["secretProviders"],
  resolve: M = mSource,
): string {
  const { saved } = credential;
  if (isSecretReference(saved)) return secretProviders[saved.provider]?.label ?? saved.provider;
  if (credential.choices) {
    const chosen = saved || credential.choices.fallback;
    return credential.choices.options.find(({ value }) => value === chosen)?.label ?? chosen;
  }
  if (credential.stored) return resolve(msg({ context: "a secret that is stored" })`Saved`);
  return saved || resolve(msg("Not set"));
}

export const credentialDraft = ({
  saved,
  secret,
  choices,
}: SourceControlCredential): SecretSettingDraft =>
  secret
    ? secretSettingDraft(saved)
    : { sourceId: null, text: (typeof saved === "string" && saved) || (choices?.fallback ?? "") };

/** What saving the form sends; `patch` is null when nothing was typed, which keeps what is stored. */
export function settleCredential(
  credential: SourceControlCredential,
  draft: SecretSettingDraft,
  sources: ReadonlyArray<SecretRequestSource>,
  /** Adding one needs a value, even where the host already has one. */
  adding: boolean,
  resolve: M = mSource,
): { readonly patch: CredentialPatch | null } | { readonly problem: string } {
  if (credential.secret && isBlankSecretDraft(draft)) {
    return isCredentialSet(credential) && !adding
      ? { patch: null }
      : { problem: resolve(msg("Enter a value.")) };
  }
  const value = secretSettingDraftValue(draft, sources);
  if (value === undefined) {
    return {
      problem:
        sources.find((source) => source.id === draft.sourceId)?.invalidReferenceMessage ??
        resolve(msg("Enter a valid secret reference.")),
    };
  }
  return { patch: credential.patch(typeof value === "string" ? value.trim() : value) };
}
