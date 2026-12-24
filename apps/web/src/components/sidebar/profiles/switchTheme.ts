import { getThemeSnapshot, setTheme } from "../../../hooks/useTheme";
import { canonicalThemePreference, isKnownThemePreference } from "../../../themePalette";

const CROSS_FADE_MS = 150;

let latestSwitch = 0;

/** Null, or a theme this client does not have, leaves the current theme. */
export function switchTheme(themeId: string | null): void {
  if (themeId === null || !isKnownThemePreference(themeId)) return;
  const thisSwitch = ++latestSwitch;
  // The browser runs a transition's update late, so an older one must not undo a newer switch.
  const apply = () => {
    if (thisSwitch === latestSwitch) setTheme(themeId);
  };
  if (
    typeof document.startViewTransition !== "function" ||
    window.matchMedia("(prefers-reduced-motion: reduce)").matches ||
    isActiveTheme(themeId)
  ) {
    apply();
    return;
  }
  const transition = document.startViewTransition(apply);
  // The browser skips the animation in a hidden tab or for a newer transition. The theme still
  // changes, so a rejection here is not a failure.
  transition.ready.then(shortenCrossFade, () => undefined);
  transition.finished.catch(() => undefined);
}

const isActiveTheme = (themeId: string) => {
  const { theme, themeHalves } = getThemeSnapshot();
  return themeHalves === null && theme === canonicalThemePreference(themeId);
};

function shortenCrossFade(): void {
  for (const { effect } of document.getAnimations()) {
    if (effect instanceof KeyframeEffect && effect.pseudoElement?.startsWith("::view-transition")) {
      effect.updateTiming({ duration: CROSS_FADE_MS });
    }
  }
}
