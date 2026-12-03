import {
  AdaptiveDifficulty,
  commentOn,
  ComputerOpponent,
  findCandidates,
  Game,
  GameReviewer,
  getLevel,
  groupByCategory,
  MAX_RATING,
  MoveSelector,
  summariseGame,
} from "../../core/index";
import type {
  Candidate,
  ChessEngine,
  Color,
  KeyValueStore,
  MoveClassifier,
  RatingChange,
} from "../../core/index";
import { Board2D } from "../board/board2d/board2d";
import type { BoardArrow, BoardView, BoardViewEvents, PauseMenuAction } from "../board/boardView";
import { createCoachPanel } from "../panels/coachPanel";
import { createCommentaryPanel, createVerdict } from "../panels/commentaryPanel";
import { createControls } from "../panels/controls";
import { createGameSetup } from "../panels/gameSetup";
import { createGameSummary } from "../panels/gameSummary";
import type { HelpMode, OpponentChoice } from "../panels/gameSetup";
import { createMoveList } from "../panels/moveList";
import { createPromotionDialog } from "../panels/promotionDialog";
import { createStatusBar } from "../panels/statusBar";
import { createTickScale } from "../panels/tickScale";

function other(color: Color): Color {
  return color === "white" ? "black" : "white";
}

/** The coach's suggestions, and the position they were worked out for. */
interface CoachAdvice {
  fen: string;
  candidates: Candidate[];
}

/** Builds the screen where a game is played: board on the left, panel on the right. */
export interface PlayScreenActions {
  /** Returns to the app's Learn tab after confirming Main Menu. */
  onMainMenu?(): void;
}

export function createPlayScreen(
  container: HTMLElement,
  engine: ChessEngine,
  store: KeyValueStore,
  classifier: MoveClassifier,
  actions: PlayScreenActions = {},
): void {
  const game = new Game();
  const selector = new MoveSelector(game);
  const adaptive = new AdaptiveDifficulty(store);
  const opponent = new ComputerOpponent(game, engine, adaptive.getLevel());
  // Created after the opponent on purpose: both react to each move, and the
  // opponent's request should reach the engine first so its reply is not delayed.
  const reviewer = new GameReviewer(game, engine, { classifier });

  // The choices the player makes in the setup panel.
  let opponentChoice: OpponentChoice = "adaptive";
  let playerColor: Color = "white";
  let orientation: Color = "black";
  let engineError = false;
  let gamePaused = false;
  let suppressGamepadUntil = 0;

  // How the adaptive level changed after the game that just ended. It is set
  // once per game, when the game is over and every move has been reviewed.
  let levelChange: RatingChange | null = null;
  let gameRated = false;

  // The kind of help the player chose.
  let helpMode: HelpMode = "commenter";
  // Coach mode: the suggestions for the current position, the position we
  // are waiting on, and the suggestion the player is looking at.
  let advice: CoachAdvice | null = null;
  let adviceRequestedFor: string | null = null;
  let previewed: Candidate | null = null;

  // Controller state & focus navigation
  let padFile = 4; // 'e'
  let padRank = 1; // '2'
  let padActive = false;
  let promoIndex = 0;
  let activeArea: "board" | "panel" | "coach" = "board";
  let panelIndex = 0;
  let coachFocusIndex = 0;

  function getPadSquare(): string {
    return `${"abcdefgh"[padFile]}${padRank + 1}`;
  }

  function getCoachCandidates(): Candidate[] {
    const { fen } = game.getPosition();
    if (advice?.fen !== fen) return [];
    return groupByCategory(advice.candidates).flatMap((group) => group.candidates);
  }

  const screen = document.createElement("main");
  screen.className = "play-screen";

  // Left: the plinth, holding the status line, the board and the level scale.
  // Right: the panel, holding the coach, the commentary and the settings.
  const plinth = document.createElement("div");
  plinth.className = "plinth";
  const boardArea = document.createElement("div");
  boardArea.className = "board-area";
  const sidePanel = document.createElement("aside");
  sidePanel.className = "side-panel";
  screen.append(plinth, sidePanel);
  container.replaceChildren(screen);

  // What a board reports back. Both boards use the same two messages.
  const boardEvents: BoardViewEvents = {
    onPick: (square) => {
      if (!gamePaused) selector.pick(square);
    },
    onDrop: (from, to) => {
      if (!gamePaused) selector.drop(from, to);
    },
    onPauseMenuVisibilityChange: (visible) => {
      gamePaused = visible;
      boardArea.toggleAttribute("inert", visible);
      sidePanel.toggleAttribute("inert", visible);
      if (visible) opponent.pause();
      else {
        suppressGamepadUntil = performance.now() + 350;
        opponent.resume();

        refreshCoach();
        draw();
      }
    },
    onPauseMenuAction: (action: PauseMenuAction) => {
      switch (action.type) {
        case "set-helper":
          setup.setHelpMode(action.mode);
          break;
        case "set-difficulty":
          setup.setOpponentChoice(action.level);
          break;
        case "main-menu":
          // Confirming Main Menu starts a fresh game and restores the default
          // player side before returning to the Learn tab.
          previewed = null;
          game.newGame();
          playerColor = "white";
          orientation = "white";
          setup.setPlayerColor("white");
          actions.onMainMenu?.();
          break;
      }
    },
  };
  // The board on screen. It starts flat; the player can switch to 3D.
  let board: BoardView = new Board2D(boardArea, boardEvents);
  let boardKind: "2d" | "3d" = "2d";
  let canUse3d = true;

  /** Swaps the flat board for the 3D one, or back again. */
  async function toggleBoardView(): Promise<void> {
    if (boardKind === "3d") {
      board.destroy();
      board = new Board2D(boardArea, boardEvents);
      boardKind = "2d";
      if (activeArea === "coach") activeArea = "board";
      previewed = null;
      draw();
      return;
    }
    try {
      // The 3D code is large, so it is only downloaded when first asked for.
      const { Board3D } = await import("../board/board3d/board3d");
      const board3d = new Board3D(boardArea, boardEvents);
      board.destroy();
      board = board3d;
      boardKind = "3d";
      if (helpMode === "coach") activeArea = "coach";
    } catch (error) {
      // This device cannot draw 3D graphics. Keep the flat board and hide the button.
      console.error("3D board unavailable:", error);
      canUse3d = false;
    }
    draw();
  }

  const promotion = createPromotionDialog({
    onChoose: (piece) => selector.choosePromotion(piece),
    onCancel: () => selector.cancelPromotion(),
  });
  boardArea.append(promotion.element);

  const status = createStatusBar();
  const coach = createCoachPanel({
    onPreview: (candidate) => {
      previewed = candidate;
      draw();
    },
    // Picking a suggestion plays it through the same door as a mouse move.
    onChoose: (candidate) => {
      previewed = null;
      game.attemptMove(candidate.move.from, candidate.move.to, candidate.move.promotion);
    },
  });
  const commentary = createCommentaryPanel();
  const setup = createGameSetup(
    {
      onOpponentChanged: (choice) => {
        opponentChoice = choice;
        applySetup();
      },
      onPlayerColorChanged: (color) => {
        playerColor = color;
        orientation = color;
        applySetup();
      },
      onHelpModeChanged: (mode) => {
        helpMode = mode;
        previewed = null;
        coachFocusIndex = 0;

        if (mode === "coach" && boardKind === "3d") {
          activeArea = "coach";
        } else if (activeArea === "coach") {
          activeArea = "board";
        }

        // Do not start engine analysis while the pause menu has paused the
        // opponent. The resume callback requests Coach analysis after resume.
        if (!gamePaused) {
          refreshCoach();
        }
        draw();
      },
    },
    opponentChoice,
    helpMode,
                  );

  const controls = createControls({
    onNewGame: () => game.newGame(),
    onUndo: () => opponent.undoTurn(),
    onFlip: () => {
      orientation = other(orientation);
      draw();
    },
    onToggleView: () => void toggleBoardView(),
  });
  const moveList = createMoveList();
  const summary = createGameSummary({ onPlayAgain: () => game.newGame() });
  // The opponent's level, shown as a marker on a scale of ten under the board.
  const level = document.createElement("p");
  level.className = "level";
  const levelText = document.createElement("span");
  const levelScale = createTickScale(MAX_RATING, "scale-level", { start: "1", end: String(MAX_RATING) });
  level.append(levelText, levelScale.element);

  plinth.append(status.element, boardArea, level);

  // The panel has a part that scrolls and a foot that stays put. The foot
  // holds the verdict on the last move and the game buttons, so they are
  // always in view however long the coach's list is.
  const panelScroll = document.createElement("div");
  panelScroll.className = "panel-scroll";
  panelScroll.append(summary.element, coach.element, commentary.element, setup.element, moveList.element);
  const panelFoot = document.createElement("div");
  panelFoot.className = "panel-foot";
  const verdict = createVerdict();
  panelFoot.append(verdict.element, controls.element);
  sidePanel.append(panelScroll, panelFoot);

  /** Tells the opponent and the board who controls which pieces. */
  function applySetup(): void {
    if (opponentChoice === "friend") {
      selector.setMovableColors(["white", "black"]);
      opponent.setComputerColor(null);
      // Feedback is for games against the computer.
      reviewer.setPlayerColor(null);
    } else {
      selector.setMovableColors([playerColor]);
      reviewer.setPlayerColor(playerColor);
      opponent.setLevel(opponentChoice === "adaptive" ? adaptive.getLevel() : getLevel(opponentChoice));
      opponent.setComputerColor(other(playerColor));
    }
    refreshCoach();
    draw();
  }

  /** True when a human is the one who has to move now. */
  function isHumanTurn(): boolean {
    const position = game.getPosition();
    if (position.status !== "playing") return false;
    return opponentChoice === "friend" || position.turn === playerColor;
  }

  /** In Coach mode, asks for suggestions whenever it becomes the player's turn. */
  function refreshCoach(): void {
    if (helpMode !== "coach" || !isHumanTurn() || engineError) return;
    const { fen, lastMove } = game.getPosition();
    if (advice?.fen === fen || adviceRequestedFor === fen) return;

    adviceRequestedFor = fen;
    console.info("[Coach] Generating suggestions for current position...");
    findCandidates(engine, classifier, fen, lastMove)
      .then((candidates) => {
        console.info(`[Coach] Generated ${candidates.length} candidate moves.`, candidates);
        if (game.getPosition().fen === fen) {
          advice = { fen, candidates };
          coachFocusIndex = 0;
          if (activeArea === "coach") previewed = getCoachCandidates()[0] ?? null;
        }
      })
      .catch((error) => {
        console.error("[Coach] Generation failed:", error);
        if (game.getPosition().fen === fen) engineError = true;
      })
      .finally(() => {
        if (adviceRequestedFor === fen) adviceRequestedFor = null;
        draw();
      });
  }

  // One function redraws everything from the current game and selection.
  function draw(): void {
    const position = game.getPosition();
    const selection = selector.getState();
    const againstComputer = opponentChoice !== "friend";
    const humanTurn = isHumanTurn();
    const reviews = reviewer.getReviews();

    const coaching = helpMode === "coach";
    const currentAdvice = coaching && advice?.fen === position.fen ? advice : null;
    const coachGroups = currentAdvice ? groupByCategory(currentAdvice.candidates) : [];
    const coachCandidates = coachGroups.flatMap((group) => group.candidates);
    if (coachCandidates.length === 0) coachFocusIndex = 0;
    else coachFocusIndex = Math.max(0, Math.min(coachFocusIndex, coachCandidates.length - 1));
    // The suggestion being looked at is drawn on the board: an arrow for the
    // move, plus the squares and arrows that explain it.
    const shown = currentAdvice && previewed ? previewed : null;
    const arrows: BoardArrow[] = shown
      ? [{ from: shown.move.from, to: shown.move.to, kind: "move" }, ...shown.arrows]
      : [];

    const baseMarks = shown ? shown.squares : [];
    const activeMarks =
      padActive && activeArea === "board"
        ? [...baseMarks, { square: getPadSquare(), kind: "control" as const }]
        : baseMarks;

    board.render({
      position,
      orientation: boardKind === "3d" ? "white" : orientation,
      selected: selection.selected,
      targets: selection.targets,
      arrows,
      marks: activeMarks,
      warningSquares: [],
      ...(padActive && activeArea === "board" ? { padCursor: getPadSquare() } : {}),
    } as any);



    // Outline visual kursor pada papan 2D bila fokus di papan
    if (padActive && activeArea === "board" && boardKind === "2d") {
      const sq = getPadSquare();
      const allSq = boardArea.querySelectorAll("[data-square]");
      allSq.forEach((el) => {
        (el as HTMLElement).style.outline =
          el.getAttribute("data-square") === sq ? "3px solid #00e5ff" : "";
        (el as HTMLElement).style.outlineOffset =
          el.getAttribute("data-square") === sq ? "-3px" : "";
      });
    } else {
      boardArea.querySelectorAll("[data-square]").forEach((el) => {
        (el as HTMLElement).style.outline = "";
      });
    }

    // Outline visual untuk elemen di Side Panel jika fokus di panel
    const panelElements = Array.from(
      sidePanel.querySelectorAll<HTMLElement>("button, select, input, [role='button']")
    ).filter((el) => el.offsetParent !== null && !el.hasAttribute("disabled"));

    panelElements.forEach((el, idx) => {
      if (activeArea === "panel" && idx === panelIndex) {
        el.style.outline = "3px solid #00e5ff";
        el.style.outlineOffset = "2px";
        el.scrollIntoView({ block: "nearest", behavior: "smooth" });
      } else {
        el.style.outline = "";
        el.style.outlineOffset = "";
      }
    });

    status.update(position, {
      playerColor: againstComputer ? playerColor : null,
      engineError: againstComputer && engineError,
    });
    coach.update({
      visible: coaching,
      playersTurn: humanTurn,
      loading: coaching && humanTurn && currentAdvice === null && !engineError,
      groups: coachGroups,
      selectedSquare: selection.selected,
    });

    board.setCoach?.({
      visible: coaching && boardKind === "3d",
      playersTurn: humanTurn,
      loading: coaching && humanTurn && currentAdvice === null && !engineError,
      error: engineError,
      groups: coachGroups,
      focusedIndex: activeArea === "coach" && coachCandidates.length > 0 ? coachFocusIndex : null,
      selectedMove: previewed?.move ?? null,
    });

    // Give the controller's current panel item real DOM focus as well as a
    // visual outline. Coach buttons use that focus to preview their move on
    // the board and in the 3D Coach display.
    if (activeArea === "panel") {
      const focusedPanelElements = Array.from(
        sidePanel.querySelectorAll<HTMLElement>("button, select, input, [role='button']"),
      ).filter((el) => el.offsetParent !== null && !el.hasAttribute("disabled"));
      const focused = focusedPanelElements[panelIndex];
      if (focused && document.activeElement !== focused) {
        focused.focus({ preventScroll: true });
      }
    }
    // The Commenter needs a single player to comment on, so it is off with
    // two humans. It also runs in Coach mode, rating the move that was picked.
    const commenting = helpMode !== "none" && againstComputer;
    const comments = reviews.map(commentOn);
    const thinking = reviewer.pendingCount() > 0;
    // Keep the familiar desktop commentary panel. The 3D board also mirrors
    // the latest review into its in-world speech bubble for WebXR.
    commentary.update(commenting, comments, thinking);
    board.setCommentary?.(
      comments.length > 0 ? comments[comments.length - 1] : null,
      thinking,
      commenting && boardKind === "3d",
    );
    verdict.update(commenting && comments.length > 0 ? comments[comments.length - 1] : null);
    // The three fixed levels sit at steps 2, 5 and 8 of the same ladder.
    const fixedSteps = { beginner: 2, casual: 5, challenger: 8 };
    level.hidden = !againstComputer;
    if (opponentChoice === "adaptive") {
      const rating = adaptive.getRating();
      levelText.textContent = `Adaptive level ${rating} of ${MAX_RATING}`;
      levelScale.update(rating - 1, `Opponent level ${rating} of ${MAX_RATING}`);
    } else if (opponentChoice !== "friend") {
      const step = fixedSteps[opponentChoice];
      levelText.textContent = `${getLevel(opponentChoice).name} level`;
      levelScale.update(step - 1, `Opponent level ${step} of ${MAX_RATING}`);
    }
    controls.update({ canUndo: position.history.length > 0, view: boardKind, canUse3d });
    moveList.update(position.history, helpMode === "none" ? [] : reviews);
    const gameSummary =
      againstComputer && position.status !== "playing"
        ? summariseGame(position, reviews, playerColor)
        : null;

    // Adjust the adaptive level once, after the last move has been reviewed.
    if (gameSummary && opponentChoice === "adaptive" && !gameRated && reviewer.pendingCount() === 0) {
      gameRated = true;
      levelChange = adaptive.recordGame(gameSummary);
      opponent.setLevel(adaptive.getLevel());
      setup.setAdaptiveRating(adaptive.getRating());
    }
    summary.update(gameSummary, reviewer.pendingCount(), opponentChoice === "adaptive" ? levelChange : null);
    promotion.update(selection.pendingPromotion ? position.turn : null);

    if (selection.pendingPromotion) {
      const promoButtons = Array.from(promotion.element.querySelectorAll<HTMLElement>("button, a"));
      promoButtons.forEach((btn, idx) => {
        btn.style.outline = idx === promoIndex ? "3px solid #00e5ff" : "";
        btn.style.outlineOffset = idx === promoIndex ? "2px" : "";
      });
    }
  }

  game.onPositionChanged((position) => {
    // Suggestions belong to one position and are dropped when it changes.
    previewed = null;
    coachFocusIndex = 0;
    // A fresh game can be rated again.
    if (position.history.length === 0) {
      gameRated = false;
      levelChange = null;
    }
    refreshCoach();
    draw();
  });
  selector.onChange(draw);
  reviewer.onChange(draw);
  opponent.onThinkingChanged(draw);
  opponent.onError((error) => {
    console.error("Chess engine problem:", error);
    engineError = true;
    draw();
  });
  setup.setAdaptiveRating(adaptive.getRating());
  applySetup();

  // ---------- DS4 & Xbox 360 Controller Integration ----------
  let prevPickPressed = false;
  let prevMovePressed = false;
  let prevTogglePressed = false;
  let prevCancelPressed = false;
  let lastMoveTimestamp = 0;
  const MOVE_COOLDOWN_MS = 175;
  const STICK_DEADZONE = 0.55;

  function pollGamepad(): void {
    const gamepads = navigator.getGamepads ? navigator.getGamepads() : [];
    const gp = board.getControllerGamepad?.() ?? gamepads.find((g) => g && g.connected) ?? null;

    if (gp && !container.hidden) {
      // Board3D owns pause-menu navigation. Do not let this gameplay poller
      // also move pieces or change panel focus while that menu is open.
      if (gamePaused || board.isPauseMenuOpen?.() || performance.now() < suppressGamepadUntil) {
        prevPickPressed = gp.buttons[0]?.pressed ?? false;
        prevMovePressed = gp.buttons[2]?.pressed ?? false;
        prevTogglePressed = gp.buttons[3]?.pressed ?? false;
        prevCancelPressed = gp.buttons[1]?.pressed ?? false;
        lastMoveTimestamp = 0;
        requestAnimationFrame(pollGamepad);
        return;
      }

      const now = performance.now();
      const currentSelection = selector.getState();

      // Butang toggle fokus: Segitiga (DS4) / Y (Xbox) -> button 3
      const togglePressed = gp.buttons[3]?.pressed ?? false;
      if (togglePressed && !prevTogglePressed) {
        if (boardKind === "3d" && helpMode === "coach") {
          activeArea = activeArea === "coach" ? "board" : "coach";
          if (activeArea === "coach") previewed = getCoachCandidates()[coachFocusIndex] ?? null;
          else previewed = null;
        } else {
          activeArea = activeArea === "board" ? "panel" : "board";
        }
        draw();
      }
      prevTogglePressed = togglePressed;

      let dpadUp = gp.buttons[12]?.pressed ?? false;
      let dpadDown = gp.buttons[13]?.pressed ?? false;
      let dpadLeft = gp.buttons[14]?.pressed ?? false;
      let dpadRight = gp.buttons[15]?.pressed ?? false;

      if (gp.axes.length >= 8) {
        if (gp.axes[6] < -STICK_DEADZONE) dpadLeft = true;
        if (gp.axes[6] > STICK_DEADZONE) dpadRight = true;
        if (gp.axes[7] < -STICK_DEADZONE) dpadUp = true;
        if (gp.axes[7] > STICK_DEADZONE) dpadDown = true;
      }

      const stickX = gp.axes[0] ?? 0;
      const stickY = gp.axes[1] ?? 0;
      const rightStickY = gp.axes[3] ?? 0;
      

      let moveX = 0;
      let moveY = 0;

      if (dpadLeft || stickX < -STICK_DEADZONE) moveX = -1;
      else if (dpadRight || stickX > STICK_DEADZONE) moveX = 1;

      if (dpadUp || stickY < -STICK_DEADZONE) moveY = -1;
      else if (dpadDown || stickY > STICK_DEADZONE) moveY = 1;

      const pickPressed = gp.buttons[0]?.pressed ?? false; // X (DS4) / A (Xbox)
      const movePressed = gp.buttons[2]?.pressed ?? false; // Petak (DS4) / X (Xbox)
      const cancelPressed = gp.buttons[1]?.pressed ?? false; // Circle (DS4) / B (Xbox)

      if (currentSelection.pendingPromotion) {
        const promoButtons = Array.from(promotion.element.querySelectorAll<HTMLElement>("button, a"));
        const maxIdx = Math.max(0, promoButtons.length - 1);

        if ((moveX !== 0 || moveY !== 0) && now - lastMoveTimestamp > MOVE_COOLDOWN_MS) {
          if (moveX !== 0) {
            promoIndex = (promoIndex + moveX + (maxIdx + 1)) % (maxIdx + 1);
          }
          lastMoveTimestamp = now;
          draw();
        } else if (moveX === 0 && moveY === 0) {
          lastMoveTimestamp = 0;
        }

        if ((pickPressed && !prevPickPressed) || (movePressed && !prevMovePressed)) {
          const pieces = ["queen", "rook", "bishop", "knight"] as const;
          const selectedPiece = pieces[promoIndex];

          if (selectedPiece) {
          selector.choosePromotion(selectedPiece);
          } else {
          selector.cancelPromotion();
          }
          promoIndex = 0;
          draw();
        }
      }
      // In-world 3D Coach panel: D-pad Up/Down browses suggestions; X plays one.
      else if (activeArea === "coach" && boardKind === "3d") {
        const candidates = getCoachCandidates();

        if ((moveX !== 0 || moveY !== 0) && now - lastMoveTimestamp > MOVE_COOLDOWN_MS) {
          if (moveY !== 0 && candidates.length > 0) {
            coachFocusIndex = (coachFocusIndex + (moveY > 0 ? 1 : -1) + candidates.length) % candidates.length;
            previewed = candidates[coachFocusIndex] ?? null;
          } else if (moveX < 0) {
            activeArea = "board";
            previewed = null;
          }
          lastMoveTimestamp = now;
          draw();
        } else if (moveX === 0 && moveY === 0) {
          lastMoveTimestamp = 0;
        }

        if ((pickPressed && !prevPickPressed) || (movePressed && !prevMovePressed)) {
          const candidate = candidates[coachFocusIndex];
          if (candidate) {
            previewed = null;
            game.attemptMove(candidate.move.from, candidate.move.to, candidate.move.promotion);
          }
          draw();
        }

        if (cancelPressed && !prevCancelPressed) {
          activeArea = "board";
          previewed = null;
          draw();
        }
      }
      // SIDE PANEL
      else if (activeArea === "panel") {
        const panelElements = Array.from(
          sidePanel.querySelectorAll<HTMLElement>("button, select, input, [role='button']")
        ).filter((el) => el.offsetParent !== null && !el.hasAttribute("disabled"));

        const maxPanelIdx = Math.max(0, panelElements.length - 1);

if (Math.abs(rightStickY) > STICK_DEADZONE) {
  panelScroll.scrollTop += rightStickY * 8;
}

if ((moveX !== 0 || moveY !== 0) && now - lastMoveTimestamp > MOVE_COOLDOWN_MS) {
  if (moveY !== 0) {
    // D-pad atas/bawah untuk navigasi antara butang
    panelIndex = (panelIndex + (moveY > 0 ? 1 : -1) + (maxPanelIdx + 1)) % (maxPanelIdx + 1);
  } else if (moveX < 0) {
    // D-pad kiri untuk kembali ke papan catur
    activeArea = "board";
    padFile = orientation === "white" ? 7 : 0;
  }

  lastMoveTimestamp = now;
  draw();
} else if (moveX === 0 && moveY === 0) {
  lastMoveTimestamp = 0;
}

        // Tekan X / A atau Petak / X untuk klik butang / pilih dropdown di panel
        if ((pickPressed && !prevPickPressed) || (movePressed && !prevMovePressed)) {
          const targetEl = panelElements[panelIndex];
          if (targetEl) {
            targetEl.click();
            // Jika ia elemen select (dropdown), buka atau tukar nilai
            if (targetEl.tagName.toLowerCase() === "select") {
              targetEl.focus();
            }
          }
          draw();
        }
      } 
      // Chess board controller
      else {
        if ((moveX !== 0 || moveY !== 0) && now - lastMoveTimestamp > MOVE_COOLDOWN_MS) {
         const fileMultiplier =
  boardKind === "3d" ? 1 : orientation === "white" ? 1 : -1;

const rankMultiplier =
  boardKind === "3d" ? -1 : orientation === "white" ? 1 : -1;

const nextFile = padFile + moveX * fileMultiplier;

          const boardRightEdge =
  boardKind === "3d"
    ? 7
    : orientation === "white"
      ? 7
      : 0;

if (moveX > 0 && padFile === boardRightEdge) {
  if (boardKind === "3d" && helpMode === "coach") {
    activeArea = "coach";

    const candidates = getCoachCandidates();
    coachFocusIndex = Math.min(
      coachFocusIndex,
      Math.max(0, candidates.length - 1)
    );

    previewed = candidates[coachFocusIndex] ?? null;
  } else {
    activeArea = "panel";
    panelIndex = 0;
  }
} else {
  padFile = Math.max(0, Math.min(7, nextFile));
  padRank = Math.max(0, Math.min(7, padRank + moveY * rankMultiplier));
}
          padActive = true;
          lastMoveTimestamp = now;
          draw();
        } else if (moveX === 0 && moveY === 0) {
          lastMoveTimestamp = 0;
        }

        if (pickPressed && !prevPickPressed) {
          padActive = true;
          const targetSq = getPadSquare();
          selector.pick(targetSq);
          draw();
        }

        if (movePressed && !prevMovePressed) {
          padActive = true;
          const targetSq = getPadSquare();
          if (currentSelection.selected) {
            selector.drop(currentSelection.selected, targetSq);
          } else {
            selector.pick(targetSq);
          }
          draw();
        }
      }

      prevPickPressed = pickPressed;
      prevMovePressed = movePressed;
      prevCancelPressed = cancelPressed;
    }

    requestAnimationFrame(pollGamepad);
  }

  requestAnimationFrame(pollGamepad);
}