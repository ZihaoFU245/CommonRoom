import { loginRegressions } from "./login.mjs";
import {
  navigationRegressions,
  conversationNavigationRegressions,
} from "./navigation.mjs";
import { profileAndAvatarRegressions } from "./profile-and-avatar.mjs";
import { timelineRegressions } from "./timeline.mjs";
import { composerRegressions, selectionReplyRegressions } from "./composer.mjs";
import { preferencesRegressions } from "./preferences.mjs";
import { profileAppearanceRegressions } from "./profile-appearance.mjs";
import { mediaRegressions } from "./media.mjs";
import { consoleRegressions } from "./console.mjs";
import { libraryUploadsRegressions } from "./library-uploads.mjs";
import { libraryPickerRegressions } from "./library-picker.mjs";
import { libraryOwnershipRegressions } from "./library-ownership.mjs";
import { results } from "./harness.mjs";

window.browserTestProgress = results;
await loginRegressions();
await navigationRegressions();
await profileAndAvatarRegressions();
await timelineRegressions();
await composerRegressions();
await preferencesRegressions();
// The appearance suite checks the initial lazy-load of the color picker.
await profileAppearanceRegressions();
await conversationNavigationRegressions();
await mediaRegressions();
await consoleRegressions();
await libraryUploadsRegressions();
await libraryPickerRegressions();
await libraryOwnershipRegressions();
await selectionReplyRegressions();

document.querySelector("#results").textContent = JSON.stringify(
  results,
  null,
  2,
);

window.browserTestResults = results;
