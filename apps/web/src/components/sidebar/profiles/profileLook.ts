import type { SidebarProfileIcon, SidebarProfileIconColor } from "@t3tools/contracts/settings";
import {
  BriefcaseIcon,
  CpuIcon,
  FolderIcon,
  HashIcon,
  HouseIcon,
  LaptopIcon,
  type LucideIcon,
  MonitorIcon,
  // oxlint-disable-next-line t3code/no-sparkles-icon -- a workspace icon the person picks, like a project icon
  SparklesIcon,
} from "lucide-react";

export const PROFILE_ICONS: Record<SidebarProfileIcon, LucideIcon> = {
  house: HouseIcon,
  briefcase: BriefcaseIcon,
  sparkles: SparklesIcon,
  cpu: CpuIcon,
  folder: FolderIcon,
  monitor: MonitorIcon,
  laptop: LaptopIcon,
  hash: HashIcon,
};

// Light values are darker than dark ones so an icon keeps 3:1 against a light sidebar.
export const PROFILE_ICON_COLORS: Record<SidebarProfileIconColor, string> = {
  violet: "text-[oklch(0.58_0.15_292)] dark:text-[oklch(0.72_0.15_292)]",
  teal: "text-[oklch(0.55_0.12_190)] dark:text-[oklch(0.74_0.12_190)]",
  blue: "text-[oklch(0.57_0.14_250)] dark:text-[oklch(0.72_0.14_250)]",
  green: "text-[oklch(0.55_0.14_150)] dark:text-[oklch(0.76_0.14_150)]",
  amber: "text-[oklch(0.57_0.14_75)] dark:text-[oklch(0.8_0.14_75)]",
  rose: "text-[oklch(0.59_0.17_15)] dark:text-[oklch(0.7_0.17_15)]",
};
