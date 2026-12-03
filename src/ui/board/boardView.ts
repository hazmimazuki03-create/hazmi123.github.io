import type { CandidateGroup, Color, MarkKind, MoveChoice, MoveComment, Position, Square, SquareMark } from "../../core/index";

/** An arrow on the board. "move" is the suggested move itself; the rest explain it. */
export interface BoardArrow {
  from: Square;
  to: Square;
  kind: "move" | MarkKind;
}

/** Everything a board needs in order to draw itself. */
export interface BoardViewState {
  position: Position;
  /** Which side sits at the bottom of the board. */
  orientation: Color;
  selected: Square | null;
  targets: Square[];
  /** Arrows to draw over the board: the suggested move and what explains it. */
  arrows: BoardArrow[];
  /** Squares to tint, e.g. the ones a hinted move controls. */
  marks: SquareMark[];
  /** Squares holding pieces the player should worry about. */
  warningSquares: Square[];
}

/** The optional in-world Coach display used by the 3D board. */
export interface CoachBoardState {
  visible: boolean;
  playersTurn: boolean;
  loading: boolean;
  error?: boolean;
  groups: CandidateGroup[];

  /** Index of the candidate currently highlighted by the controller. */
  focusedIndex: number | null;

  /** The suggestion currently being previewed. */
  selectedMove: MoveChoice | null;
}

/** What a board reports back when the player touches it. */
export type PauseMenuAction =
  | { type: "set-helper"; mode: "commenter" | "coach" }
  | { type: "set-difficulty"; level: "adaptive" | "beginner" | "casual" | "challenger" }
  | { type: "main-menu" };

export interface BoardViewEvents {
  /** A square was clicked or tapped. */
  onPick(square: Square): void;
  /** A piece was dragged from one square and released on another. */
  onDrop(from: Square, to: Square): void;
  /** Optional actions from the in-world 3D pause menu. */
  onPauseMenuAction?(action: PauseMenuAction): void;
  /** Lets the game pause/resume its opponent and input while the menu is open. */
  onPauseMenuVisibilityChange?(visible: boolean): void;
}

/**
 * The contract every board follows. The 2D board implements it now and the
 * 3D board will implement it later, so the rest of the app does not care
 * which one is on screen.
 */
export interface BoardView {
  render(state: BoardViewState): void;
  /** Optional 3D-only Coach display; flat boards keep their existing HTML panel. */
  setCoach?(state: CoachBoardState): void;
  /** Optional 3D-only commentary display; flat boards keep their existing UI. */
  setCommentary?(comment: MoveComment | null, thinking: boolean, visible: boolean): void;
  /** True while the in-world pause menu has focus. */
  isPauseMenuOpen?(): boolean;
  /** Controller input, including WebXR input-source gamepads when in immersive VR. */
  getControllerGamepad?(): Gamepad | null;
  destroy(): void;
}
