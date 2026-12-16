import { useGT } from "gt-react";
import {
  AlarmClockIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotDashedIcon,
  MessageCircleQuestionIcon,
  ShieldQuestionIcon,
  SignpostIcon,
  UnplugIcon,
  UserRoundIcon,
} from "lucide-react";

import { cn } from "~/lib/utils";

import type { SidebarThreadStatus } from "../Sidebar.logic";

export const TOP_STATUS_ICONS = {
  connection: UnplugIcon,
  working: CircleDashedIcon,
  waiting: CircleDotDashedIcon,
  input: MessageCircleQuestionIcon,
  request: UserRoundIcon,
  approval: ShieldQuestionIcon,
  decision: SignpostIcon,
  failed: CircleAlertIcon,
  done: CircleCheckIcon,
  woke: AlarmClockIcon,
} as const;

export function TopStatusIcon(props: { icon: keyof typeof TOP_STATUS_ICONS; className: string }) {
  const Icon = TOP_STATUS_ICONS[props.icon];
  return <Icon aria-hidden className={cn("shrink-0", props.className)} />;
}

/** The word, icon and color a sidebar row puts on a thread's state; null when it is quiet. */
export function useThreadRunStatus({
  status,
  isWoke,
  isUnread,
  goalActive,
}: {
  readonly status: SidebarThreadStatus;
  readonly isWoke: boolean;
  readonly isUnread: boolean;
  readonly goalActive: boolean;
}) {
  const gt = useGT();
  return status === "preparing" || status === "working"
    ? {
        label:
          status === "preparing"
            ? gt`Setting up`
            : goalActive
              ? gt({ context: "thread status: working on a goal" })`Goal`
              : gt({ context: "thread status" })`Working`,
        icon: "working" as const,
        className: "text-info-foreground",
      }
    : status === "waiting"
      ? {
          label: gt({ context: "thread status" })`Waiting`,
          icon: "waiting" as const,
          className: "text-muted-foreground",
        }
      : status === "approval"
        ? {
            label: gt({ context: "thread status: needs approval" })`Approval`,
            icon: "approval" as const,
            className: "text-warning-foreground",
          }
        : status === "input"
          ? {
              label: gt({ context: "thread status: needs user input" })`Input`,
              icon: "input" as const,
              className: "text-indigo-600 dark:text-indigo-300",
            }
          : status === "decision"
            ? {
                label: gt({ context: "thread status: dispatch decision waiting" })`Decision`,
                icon: "decision" as const,
                className: "text-warning-foreground",
              }
            : status === "request"
              ? {
                  label: gt({ context: "thread status: guest request" })`Request`,
                  icon: "request" as const,
                  className: "text-guest-foreground",
                }
              : status === "limited"
                ? {
                    label: gt({ context: "thread status: usage limited" })`Limited`,
                    icon: "failed" as const,
                    className: "text-warning-foreground",
                  }
                : status === "failed"
                  ? {
                      label: gt({ context: "thread status" })`Failed`,
                      icon: "failed" as const,
                      className: "text-error-foreground",
                    }
                  : isWoke
                    ? {
                        label: gt({ context: "thread status: woke from snooze" })`Woke`,
                        icon: "woke" as const,
                        className: "text-warning-foreground",
                      }
                    : isUnread
                      ? {
                          label: gt({ context: "thread status" })`Done`,
                          icon: "done" as const,
                          className: "text-success-foreground",
                        }
                      : null;
}
