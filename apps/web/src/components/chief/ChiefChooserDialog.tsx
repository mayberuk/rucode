import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { create } from "zustand";

import { useEnvironmentProvidersIgnoringCheckedAt } from "../../state/environments";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { DialogWindow } from "../DialogWindow";
import { sidebarProfilesAtom } from "../sidebar/profiles/useSidebarProfiles";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Skeleton } from "../ui/skeleton";
import { useCoordinatorFeed } from "../coordinator/useCoordinator";
import { ChatsFailed, ChiefChatChooser } from "./ChiefSetup";
import { useChiefChats } from "./useChiefChats";

const useRequest = create<{ request: { readonly environmentId: EnvironmentId } | null }>(() => ({
  request: null,
}));

export function openChiefChooser(environmentId: EnvironmentId) {
  useRequest.setState({ request: { environmentId } });
}

export function ChiefChooserDialogHost() {
  const request = useRequest((state) => state.request);
  if (!request) return null;
  // A slow choice can finish after its chooser was closed and another opened.
  const close = () =>
    useRequest.setState((state) => (state.request === request ? { request: null } : state));
  return (
    <DialogWindow onWindowClosed={close}>
      <ChiefChooserDialog environmentId={request.environmentId} close={close} />
    </DialogWindow>
  );
}

function ChiefChooserDialog({
  environmentId,
  close,
}: {
  environmentId: EnvironmentId;
  close: () => void;
}) {
  const gt = useGT();
  const providers = useEnvironmentProvidersIgnoringCheckedAt().get(environmentId);
  const current = useEnvironmentSettings(environmentId, (settings) => settings.chiefThreadId);
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const workspace = useAtomValue(sidebarProfilesAtom).find(({ environmentIds }) =>
    environmentIds.includes(environmentId),
  );
  const chats = useChiefChats(environmentId, providers, workspace ?? null);
  const feed = useCoordinatorFeed(environmentId);
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : close())}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{gt`Use another chat`}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {feed.kind === "failed" ? (
            <ChatsFailed detail={feed.detail} retry={feed.retry} />
          ) : chats === null ? (
            <Skeleton className="h-9 w-full" />
          ) : (
            <ChiefChatChooser
              chats={chats.filter((chat) => chat.id !== current)}
              onAdopt={async (chatId) => {
                const result = await update({
                  environmentId,
                  input: { patch: { chiefThreadId: ThreadId.make(chatId) } },
                });
                if (result._tag === "Failure") throw squashAtomCommandFailure(result);
                close();
              }}
            />
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
