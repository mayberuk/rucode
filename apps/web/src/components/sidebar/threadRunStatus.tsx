import { useGT } from "gt-react";
import {
  CircleDashedIcon,
  CircleDotDashedIcon,
  SignalZeroIcon,
  SignpostIcon,
  UnplugIcon,
} from "lucide-react";

import { cn } from "~/lib/utils";

import {
  AlarmClockFilledIcon,
  CircleAlertFilledIcon,
  CircleCheckFilledIcon,
  CircleHelpFilledIcon,
  ShieldAlertFilledIcon,
  UserAlertFilledIcon,
  UserFilledIcon,
} from "../Icons";
import type { SidebarThreadStatus } from "../Sidebar.logic";

export const TOP_STATUS_ICONS = {
  connection: UnplugIcon,
  silent: SignalZeroIcon,
  working: CircleDashedIcon,
  waiting: CircleDotDashedIcon,
  input: CircleHelpFilledIcon,
  action: UserAlertFilledIcon,
  request: UserFilledIcon,
  approval: ShieldAlertFilledIcon,
  decision: SignpostIcon,
  failed: CircleAlertFilledIcon,
  done: CircleCheckFilledIcon,
  woke: AlarmClockFilledIcon,
} as const;

export function TopStatusIcon(props: {
  icon: keyof typeof TOP_STATUS_ICONS;
  className?: string | undefined;
}) {
  const Icon = TOP_STATUS_ICONS[props.icon];
  // Icons center on the line box; Inter's caps sit half a pixel above its middle.
  return (
    <Icon aria-hidden className={cn("size-3.5 shrink-0 -translate-y-[0.5px]", props.className)} />
  );
}

/** A thread's status as rows show it: label, icon and color. Null when there is nothing to show. */
export function resolveThreadStatusPresentation(
  gt: ReturnType<typeof useGT>,
  input: {
    readonly status: SidebarThreadStatus;
    /** The thread works on an active goal. */
    readonly goal: boolean;
    readonly woke: boolean;
    readonly unread: boolean;
  },
) {
  return input.status === "preparing" || input.status === "working"
    ? {
        label:
          input.status === "preparing"
            ? gt`Setting up`
            : input.goal
              ? gt({ context: "thread status: working on a goal" })`Goal`
              : gt({ context: "thread status" })`Working`,
        icon: "working" as const,
        className: "text-info-foreground",
      }
    : input.status === "waiting"
      ? {
          label: gt({ context: "thread status" })`Waiting`,
          icon: "waiting" as const,
          className: "text-muted-foreground",
        }
      : input.status === "approval"
        ? {
            label: gt({ context: "thread status: needs approval" })`Approval`,
            icon: "approval" as const,
            className: "text-warning-foreground",
          }
        : input.status === "input"
          ? {
              label: gt({ context: "thread status: needs user input" })`Input`,
              icon: "input" as const,
              className: "text-indigo-600 dark:text-indigo-300",
            }
          : input.status === "action"
            ? {
                label: gt({
                  context:
                    "thread status: the agent waits until the user does something outside the thread",
                })`Needs you`,
                icon: "action" as const,
                className: "text-indigo-600 dark:text-indigo-300",
              }
            : input.status === "decision"
              ? {
                  label: gt({ context: "thread status: dispatch decision waiting" })`Decision`,
                  icon: "decision" as const,
                  className: "text-warning-foreground",
                }
              : input.status === "request"
                ? {
                    label: gt({ context: "thread status: guest request" })`Request`,
                    icon: "request" as const,
                    className: "text-guest-foreground",
                  }
                : input.status === "limited"
                  ? {
                      label: gt({ context: "thread status: usage limited" })`Limited`,
                      icon: "failed" as const,
                      className: "text-warning-foreground",
                    }
                  : input.status === "held"
                    ? {
                        label: gt`Message held`,
                        icon: "failed" as const,
                        className: "text-warning-foreground",
                      }
                    : input.status === "failed"
                      ? {
                          label: gt({ context: "thread status" })`Failed`,
                          icon: "failed" as const,
                          className: "text-error-foreground",
                        }
                      : input.woke
                        ? {
                            label: gt({ context: "thread status: woke from snooze" })`Woke`,
                            icon: "woke" as const,
                            className: "text-info-foreground",
                          }
                        : input.unread
                          ? {
                              label: gt({ context: "thread status" })`Done`,
                              icon: "done" as const,
                              className: "text-success-foreground",
                            }
                          : null;
}

export function useThreadRunStatus(input: {
  readonly status: SidebarThreadStatus;
  readonly isWoke: boolean;
  readonly isUnread: boolean;
  readonly goalActive: boolean;
}) {
  const gt = useGT();
  return resolveThreadStatusPresentation(gt, {
    status: input.status,
    goal: input.goalActive,
    woke: input.isWoke,
    unread: input.isUnread,
  });
}
