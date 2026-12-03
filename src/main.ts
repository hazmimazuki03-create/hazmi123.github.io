// The typeface is installed with the project and served from it, so the site
// looks the same offline.
import "@fontsource-variable/hanken-grotesk";
import "./style.css";
import { TutorialProgress, UciEngine } from "./core/index";
import { createBrowserStorage } from "./platform/browserStorage";
import { createOnnxMoveClassifier } from "./platform/onnxMoveClassifier";
import { createStockfishTransport } from "./platform/stockfishWorker";
import { createPlayScreen } from "./ui/screens/playScreen";
import { createTutorialScreen } from "./ui/screens/tutorialScreen";

type ScreenName = "learn" | "play";

const app = document.querySelector<HTMLDivElement>("#app")!;

// ---------- Header with the two main sections ----------

const header = document.createElement("header");
header.className = "app-header";
const title = document.createElement("h1");
title.textContent = "VR Chess Academy";
const nav = document.createElement("nav");
nav.className = "app-nav";
header.append(title, nav);

// Both screens are built once and kept. Switching only hides one and shows
// the other, so a game in progress is still there when you come back.
const screens: Record<ScreenName, HTMLElement> = {
  learn: document.createElement("div"),
  play: document.createElement("div"),
};
const tabs: Record<ScreenName, HTMLButtonElement> = {
  learn: navButton("Learn", "learn"),
  play: navButton("Play", "play"),
};
nav.append(tabs.learn, tabs.play);
app.append(header, screens.learn, screens.play);

function navButton(label: string, name: ScreenName): HTMLButtonElement {
  const el = document.createElement("button");
  el.type = "button";
  el.textContent = label;
  el.addEventListener("click", () => show(name));
  return el;
}

function show(name: ScreenName): void {
  for (const key of Object.keys(screens) as ScreenName[]) {
    screens[key].hidden = key !== name;
    tabs[key].classList.toggle("active", key === name);
    tabs[key].setAttribute("aria-current", key === name ? "page" : "false");
  }
}

// ---------- Build the screens ----------

// main.ts is the one place that knows about the browser-only pieces. It
// builds the real engine and the real storage and hands them to the screens,
// which only ever see the interfaces from core/.
const engine = new UciEngine(createStockfishTransport());
const storage = createBrowserStorage();
const progress = new TutorialProgress(storage);

// The trained model that names the idea behind a move. It is only downloaded
// the first time a move is reviewed.
const classifier = createOnnxMoveClassifier();

createPlayScreen(screens.play, engine, storage, classifier, {
  onMainMenu: () => show("learn"),
});
createTutorialScreen(screens.learn, progress, { onPlay: () => show("play") });

// always start with learn page.
show("learn");

// ---------- Global Controller Navigation (Learn Screen & Header Tabs) ----------
let currentFocusEl: HTMLElement | null = null;
let lastNavTime = 0;
let prevConfirm = false;
let prevL1 = false;
let prevR1 = false;
const NAV_COOLDOWN_MS = 180;
const NAV_DEADZONE = 0.55;

/** Cari semua elemen yang boleh diklik pada skrin Learn & Header */
function getClickableElements(): HTMLElement[] {
  const candidates = Array.from(
    document.querySelectorAll<HTMLElement>(
      "header button, button, a, [role='button'], [tabindex='0'], li, article",
    ),
  );

  return candidates.filter((el) => {
    // Pastikan elemen kelihatan di skrin dan tidak berada dalam skrin yang hidden
    if (el.offsetParent === null || el.hasAttribute("disabled")) return false;
    if (el.closest("[hidden]")) return false;

    const tag = el.tagName.toLowerCase();
    if (tag === "button" || tag === "a" || el.getAttribute("role") === "button") {
      return true;
    }

    // Jika kad pelajaran dibuat menggunakan <li> atau <article> yang ada teks "START" / cursor pointer
    const style = window.getComputedStyle(el);
    const hasInnerButton = el.querySelector("button, a, [role='button']") !== null;
    if (!hasInnerButton && style.cursor === "pointer") {
      return true;
    }
    return false;
  });
}

function highlightElement(target: HTMLElement | null, all: HTMLElement[]): void {
  all.forEach((el) => {
    if (el === target) {
      el.style.outline = "3px solid #00e5ff";
      el.style.outlineOffset = "3px";
    } else {
      el.style.outline = "";
      el.style.outlineOffset = "";
    }
  });
  target?.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

/** Cari elemen seterusnya mengikut arah 2D (Atas, Bawah, Kiri, Kanan) */
function findNextSpatialElement(
  current: HTMLElement,
  candidates: HTMLElement[],
  dirX: number,
  dirY: number,
): HTMLElement {
  const curRect = current.getBoundingClientRect();
  const curX = curRect.left + curRect.width / 2;
  const curY = curRect.top + curRect.height / 2;

  let bestCandidate: HTMLElement | null = null;
  let bestScore = Infinity;

  for (const el of candidates) {
    if (el === current) continue;
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;

    const dx = cx - curX;
    const dy = cy - curY;

    // Semak sama ada elemen berada pada arah yang ditolak
    if (dirX !== 0 && Math.sign(dx) !== dirX) continue;
    if (dirX !== 0 && Math.abs(dx) < 15) continue;
    if (dirY !== 0 && Math.sign(dy) !== dirY) continue;
    if (dirY !== 0 && Math.abs(dy) < 15) continue;

    // Kira jarak (beri pemberat lebih pada paksi yang berserenjang supaya kekal dalam lajur/baris)
    const primaryDist = dirX !== 0 ? Math.abs(dx) : Math.abs(dy);
    const secondaryDist = dirX !== 0 ? Math.abs(dy) : Math.abs(dx);
    const score = primaryDist + secondaryDist * 2.5;

    if (score < bestScore) {
      bestScore = score;
      bestCandidate = el;
    }
  }

  if (bestCandidate) return bestCandidate;

  // Fallback: pusing ikut urutan senarai jika tiada pada arah tepat
  const idx = candidates.indexOf(current);
  const step = dirX > 0 || dirY > 0 ? 1 : -1;
  return candidates[(idx + step + candidates.length) % candidates.length];
}

function pollGlobalGamepad(): void {
  const gamepads = navigator.getGamepads ? navigator.getGamepads() : [];
  const gp = gamepads.find((g) => g && g.connected);

  if (gp) {
    const now = performance.now();

    // L1 (LB = button 4) & R1 (RB = button 5) untuk tukar tab "Learn" <-> "Play" bila-bila masa
    const l1Pressed = gp.buttons[4]?.pressed ?? false;
    const r1Pressed = gp.buttons[5]?.pressed ?? false;
    if (l1Pressed && !prevL1) show("learn");
    if (r1Pressed && !prevR1) show("play");
    prevL1 = l1Pressed;
    prevR1 = r1Pressed;

    // Kawal skrin Learn apabila ia sedang aktif
    const hasBoardOnLearn =
      !screens.learn.hidden && screens.learn.querySelector("[data-square]") !== null;

    if (!screens.learn.hidden && !hasBoardOnLearn) {
      const clickables = getClickableElements();

      if (clickables.length > 0) {
        if (!currentFocusEl || !clickables.includes(currentFocusEl)) {
          currentFocusEl = clickables[0];
          highlightElement(currentFocusEl, clickables);
        }

        let dpadUp = gp.buttons[13]?.pressed ?? false;
        let dpadDown = gp.buttons[12]?.pressed ?? false;
        let dpadLeft = gp.buttons[14]?.pressed ?? false;
        let dpadRight = gp.buttons[15]?.pressed ?? false;

        if (gp.axes.length >= 8) {
          if (gp.axes[6] < -NAV_DEADZONE) dpadLeft = true;
          if (gp.axes[6] > NAV_DEADZONE) dpadRight = true;
          if (gp.axes[7] < -NAV_DEADZONE) dpadUp = true;
          if (gp.axes[7] > NAV_DEADZONE) dpadDown = true;
        }

        const stickX = gp.axes[0] ?? 0;
        const stickY = gp.axes[1] ?? 0;

        let dirX = 0;
        let dirY = 0;

        if (dpadLeft || stickX < -NAV_DEADZONE) dirX = -1;
        else if (dpadRight || stickX > NAV_DEADZONE) dirX = 1;
        else if (dpadUp || stickY < -NAV_DEADZONE) dirY = 1;
        else if (dpadDown || stickY > NAV_DEADZONE) dirY = -1;

        if ((dirX !== 0 || dirY !== 0) && now - lastNavTime > NAV_COOLDOWN_MS) {
          currentFocusEl = findNextSpatialElement(currentFocusEl, clickables, dirX, dirY);
          highlightElement(currentFocusEl, clickables);
          lastNavTime = now;
        } else if (dirX === 0 && dirY === 0) {
          lastNavTime = 0;
        }

        // X (DS4) / A (Xbox) atau Petak (DS4) / X (Xbox) untuk tekan pelajaran "START"
        const confirmPressed =
          (gp.buttons[0]?.pressed ?? false) || (gp.buttons[2]?.pressed ?? false);
        if (confirmPressed && !prevConfirm && currentFocusEl) {
          currentFocusEl.click();
        }
        prevConfirm = confirmPressed;
      }
    }
  }

  requestAnimationFrame(pollGlobalGamepad);
}

requestAnimationFrame(pollGlobalGamepad);