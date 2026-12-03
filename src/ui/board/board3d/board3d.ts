import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { VRButton } from "three/addons/webxr/VRButton.js";
import type { CandidateGroup, Color, MoveComment } from "../../../core/index";
import type { BoardView, BoardViewEvents, BoardViewState, CoachBoardState } from "../boardView";
import { ChessScene, squareCentre } from "./chessScene";

/** How far the pointer may travel and still count as a click, not a drag to turn the board. */
const CLICK_TOLERANCE_PX = 6;
/** How long a piece takes to slide smoothly to its new square. */
const MOVE_ANIMATION_MS = 420;

interface ActiveSlide {
  to: string;
  start: { x: number; z: number };
  end: { x: number; z: number };
  baseY: number;
  liftHeight: number;
  startedAt: number;
}

/**
 * The 3D board. It follows the same BoardView contract as the 2D board, so
 * the rest of the app treats the two exactly alike.
 *
 * Supports VR Box stereoscopic split-screen mode, 2-axis Gyroscope (Up/Down/Left/Right),
 * uninterrupted smooth 3D piece sliding/lifting animations, and full Gamepad Controller support.
 */
export class Board3D implements BoardView {
  private canvasHolder: HTMLDivElement;
  private webXRButton: HTMLElement;
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(38, 1, 0.1, 100);
  private stereoCamera = new THREE.StereoCamera();
  private controls: OrbitControls;
  private chess = new ChessScene();
  private coachGroup = new THREE.Group();
  private coachCanvas!: HTMLCanvasElement;
  private coachContext!: CanvasRenderingContext2D;
  private coachTexture!: THREE.CanvasTexture;
  private coachMaterial!: THREE.MeshBasicMaterial;
  private coachMesh!: THREE.Mesh;
  private lastCoachKey = "";
  private coachPlaneHeight = 0;
  private commentaryGroup = new THREE.Group();
  private commentaryCanvas!: HTMLCanvasElement;
  private commentaryContext!: CanvasRenderingContext2D;
  private commentaryTexture!: THREE.CanvasTexture;
  private commentaryMaterial!: THREE.MeshBasicMaterial;
  private commentaryMesh!: THREE.Mesh;
  private lastCommentaryKey = "";
  private pauseMenuGroup = new THREE.Group();
  private pauseMenuCanvas!: HTMLCanvasElement;
  private pauseMenuContext!: CanvasRenderingContext2D;
  private pauseMenuTexture!: THREE.CanvasTexture;
  private pauseMenuMaterial!: THREE.MeshBasicMaterial;
  private pauseMenuMesh!: THREE.Mesh;
  private pauseMenuVisible = false;
  private pauseMenuPage: "main" | "helper" | "difficulty" | "confirm" = "main";
  private pauseMenuIndex = 0;
  private pauseMenuLastNavigation = 0;
  private pausePreviousControlsEnabled = true;
  private prevPauseButton = false;
  private prevMenuConfirm = false;
  private prevMenuCancel = false;
  private raycaster = new THREE.Raycaster();
  private resizeObserver: ResizeObserver;

  // Penanda Kursor 3D khas untuk Controller (DS4 / Xbox 360) dalam mod 3D & VR
  private cursorMesh: THREE.Mesh;

  private orientation: Color | null = null;
  private lastFen: string | null = null;
  private pointerDown: { x: number; y: number } | null = null;
  private vrMode = false;
  private prevR3Pressed = false;
  private destroyed = false;

  
  private activeSlide: ActiveSlide | null = null;

  // Pemboleh ubah Gyroscope (Kiri/Kanan & Atas/Bawah) + Gabungan Right Stick
  private initialAlpha: number | null = null;
  private initialBeta: number | null = null;
  private initialGamma: number | null = null;
  private gyroTheta = 0;
  private gyroPhi = 0;
  private manualTheta = 0;
  private manualPhi = Math.PI / 3;

  // Save the normal desktop layout so it can be restored when WebXR ends.
  private savedChessPosition = new THREE.Vector3();
  private savedChessScale = new THREE.Vector3(1, 1, 1);
  private savedChessQuaternion = new THREE.Quaternion();
  private savedCameraPosition = new THREE.Vector3();
  private savedCameraQuaternion = new THREE.Quaternion();
  private savedControlsTarget = new THREE.Vector3();
  private savedSceneBackground: THREE.Color | THREE.Texture | null = null;
  private savedManualTheta = 0;
  private savedManualPhi = Math.PI / 3;

  constructor(container: HTMLElement, private events: BoardViewEvents) {
    this.canvasHolder = document.createElement("div");
    this.canvasHolder.className = "board3d";
    this.canvasHolder.style.position = "relative";
    container.prepend(this.canvasHolder);

    // This throws if the browser cannot do 3D graphics; the caller then keeps the 2D board.
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.xr.enabled = true;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.canvasHolder.append(this.renderer.domElement);

    // Standard WebXR button. It reports whether immersive VR is supported.
    this.webXRButton = VRButton.createButton(this.renderer);
    Object.assign(this.webXRButton.style, {
      left: "50%",
      bottom: "12px",
      transform: "translateX(-50%)",
      zIndex: "20",
      background: "rgba(0, 0, 0, 0.82)",
      color: "#ffffff",
      border: "1px solid #00e5ff",
      borderRadius: "6px",
      fontWeight: "700",
      opacity: "0.95",
    });
    this.canvasHolder.append(this.webXRButton);

    this.scene.add(this.chess.root);
    this.createCoachDisplay();
    this.createCommentaryDisplay();
    this.createPauseMenu();
    window.addEventListener("keydown", this.onKeyDown);

    // Bina Cincin Kursor 3D Biru Terang supaya nampak jelas dalam 3D & VR Box
    const ringGeo = new THREE.RingGeometry(0.34, 0.47, 32);
    ringGeo.rotateX(-Math.PI / 2);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0x00e5ff,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.95,
    });
    this.cursorMesh = new THREE.Mesh(ringGeo, ringMat);
    this.cursorMesh.position.y = 0.06;
    this.cursorMesh.visible = false;
    this.chess.root.add(this.cursorMesh);

    this.addLights();

    this.renderer.xr.addEventListener("sessionstart", this.onXRSessionStart);
    this.renderer.xr.addEventListener("sessionend", this.onXRSessionEnd);

    this.stereoCamera.eyeSep = 0.064;

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enablePan = false;
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.minDistance = 9;
    this.controls.maxDistance = 20;
    this.controls.minPolarAngle = 0.15;
    this.controls.maxPolarAngle = 1.45;
    this.controls.addEventListener("change", () => this.draw());

    const canvas = this.renderer.domElement;
    canvas.addEventListener("pointerdown", this.onPointerDown);
    canvas.addEventListener("pointerup", this.onPointerUp);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.canvasHolder);
    this.resize();

    this.startContinuousLoop();
  }

  private toggleVrMode(): void {
    // Do not combine the old split-screen VR Box mode with immersive WebXR.
    if (this.renderer.xr.isPresenting) return;

    this.vrMode = !this.vrMode;

    const offset = new THREE.Vector3().subVectors(this.camera.position, this.controls.target);
    const spherical = new THREE.Spherical().setFromVector3(offset);
    this.manualTheta = spherical.theta;
    this.manualPhi = spherical.phi;

    if (this.vrMode) {
      if (document.fullscreenElement !== this.canvasHolder) {
        this.canvasHolder.requestFullscreen?.().catch(() => undefined);
      }
      this.initGyroscope();
    } else {
      if (document.fullscreenElement === this.canvasHolder) {
        document.exitFullscreen?.().catch(() => undefined);
      }
      this.disableGyroscope();
    }
    this.resize();
  }

  /** Place the chessboard at tabletop scale when an immersive WebXR session starts. */
  private onXRSessionStart = (): void => {
    // Keep the existing VR Box mode separate from true headset-driven WebXR.
    if (this.vrMode) {
      this.vrMode = false;
      if (document.fullscreenElement === this.canvasHolder) {
        void document.exitFullscreen?.().catch(() => undefined);
      }
    }
    this.disableGyroscope();

    this.savedChessPosition.copy(this.chess.root.position);
    this.savedChessScale.copy(this.chess.root.scale);
    this.savedChessQuaternion.copy(this.chess.root.quaternion);
    this.savedCameraPosition.copy(this.camera.position);
    this.savedCameraQuaternion.copy(this.camera.quaternion);
    this.savedControlsTarget.copy(this.controls.target);
    this.savedSceneBackground = this.scene.background;
    this.savedManualTheta = this.manualTheta;
    this.savedManualPhi = this.manualPhi;

// Scale the chessboard to a comfortable VR size.
this.chess.root.scale.setScalar(0.12);
this.updatePauseMenuTransform();

// Place the board in front of the XR starting position.
this.chess.root.position.set(0, 0.65, -1.2);

this.chess.root.rotation.set(
  0,
  this.orientation === "black" ? Math.PI : 0,
  0
);

// Disable desktop camera controls during VR.
this.controls.enabled = false;
  };

  /** Restore the familiar desktop 3D view after leaving immersive VR. */
  private onXRSessionEnd = (): void => {
    this.chess.root.position.copy(this.savedChessPosition);
    this.chess.root.scale.copy(this.savedChessScale);
    this.chess.root.quaternion.copy(this.savedChessQuaternion);
    this.camera.position.copy(this.savedCameraPosition);
    this.camera.quaternion.copy(this.savedCameraQuaternion);
    this.controls.target.copy(this.savedControlsTarget);
    this.controls.enabled = true;
    this.scene.background = this.savedSceneBackground;
    this.manualTheta = this.savedManualTheta;
    this.manualPhi = this.savedManualPhi;
    this.updatePauseMenuTransform();
    this.controls.update();
    this.resize();
  };

  private initGyroscope(): void {
    this.initialAlpha = null;
    this.initialBeta = null;
    this.initialGamma = null;
    this.gyroTheta = 0;
    this.gyroPhi = 0;

    if (typeof (DeviceOrientationEvent as any).requestPermission === "function") {
      (DeviceOrientationEvent as any)
        .requestPermission()
        .then((response: string) => {
          if (response === "granted") {
            window.addEventListener("deviceorientation", this.onDeviceOrientation);
          }
        })
        .catch(console.error);
    } else {
      window.addEventListener("deviceorientation", this.onDeviceOrientation);
    }
  }

  private disableGyroscope(): void {
    window.removeEventListener("deviceorientation", this.onDeviceOrientation);
    this.initialAlpha = null;
    this.initialBeta = null;
    this.initialGamma = null;
    this.gyroTheta = 0;
    this.gyroPhi = 0;
  }

  private onDeviceOrientation = (event: DeviceOrientationEvent): void => {
    if (!this.vrMode || event.alpha === null || event.beta === null || event.gamma === null) return;

    if (this.initialAlpha === null || this.initialBeta === null || this.initialGamma === null) {
      this.initialAlpha = event.alpha;
      this.initialBeta = event.beta;
      this.initialGamma = event.gamma;
    }

    let deltaAlpha = event.alpha - this.initialAlpha;
    if (deltaAlpha > 180) deltaAlpha -= 360;
    if (deltaAlpha < -180) deltaAlpha += 360;

    let deltaBeta = event.beta - this.initialBeta;
    let deltaGamma = event.gamma - this.initialGamma;
    const isLandscape = window.innerWidth > window.innerHeight;
    const pitchDelta = isLandscape && Math.abs(deltaGamma) > Math.abs(deltaBeta) ? deltaGamma : deltaBeta;

    this.gyroTheta = -THREE.MathUtils.degToRad(deltaAlpha * 0.85);
    this.gyroPhi = -THREE.MathUtils.degToRad(pitchDelta * 0.85);

    this.applyCameraAngles();
  };

  private applyCameraAngles(): void {
    const offset = new THREE.Vector3().subVectors(this.camera.position, this.controls.target);
    const spherical = new THREE.Spherical().setFromVector3(offset);

    spherical.theta = this.manualTheta + this.gyroTheta;
    spherical.phi = Math.max(
      this.controls.minPolarAngle,
      Math.min(this.controls.maxPolarAngle, this.manualPhi + this.gyroPhi),
    );

    offset.setFromSpherical(spherical);
    this.camera.position.copy(this.controls.target).add(offset);
    this.camera.lookAt(this.controls.target);
    this.draw();
  }

  /** Updates the move suggestions displayed to the left of the 3D chessboard. */
  setCoach(state: CoachBoardState): void {
    this.coachGroup.visible = state.visible;
    if (!state.visible) {
      this.lastCoachKey = "";
      return;
    }

    const key = JSON.stringify({
      playersTurn: state.playersTurn,
      loading: state.loading,
      groups: state.groups.map((group) => ({
        label: group.label,
        candidates: group.candidates.map((candidate) => ({
          san: candidate.san,
          title: candidate.title,
          reason: candidate.reason,
          ideas: candidate.ideas,
        })),
      })),
      selectedMove: state.selectedMove,
      focusedIndex: state.focusedIndex,
      error: state.error ?? false,
    });
    if (key === this.lastCoachKey) return;
    this.lastCoachKey = key;
    this.paintCoach(state);
  }

  /** Updates the speech bubble that sits to the right of the 3D chessboard. */
  setCommentary(comment: MoveComment | null, thinking: boolean, visible: boolean): void {
    this.commentaryGroup.visible = visible;
    if (!visible) {
      this.lastCommentaryKey = "";
      return;
    }

    const key = JSON.stringify({
      thinking,
      ply: comment?.ply ?? null,
      rating: comment?.rating ?? null,
      label: comment?.ratingLabel ?? null,
      text: comment?.text ?? [],
    });
    if (key === this.lastCommentaryKey) return;
    this.lastCommentaryKey = key;
    this.paintCommentary(comment, thinking);
  }

  render(state: BoardViewState): void {
    const padCursorSq = (state as any).padCursor as string | undefined;
    if (padCursorSq) {
      const pos = squareCentre(padCursorSq);
      this.cursorMesh.position.set(pos.x, 0.06, pos.z);
      this.cursorMesh.visible = true;
    } else {
      this.cursorMesh.visible = false;
    }

    this.chess.update(state);

    if (state.orientation !== this.orientation) {
      this.orientation = state.orientation;
      if (this.renderer.xr.isPresenting) {
        this.chess.root.rotation.set(0, state.orientation === "white" ? 0 : Math.PI, 0);
      } else {
        this.chess.root.rotation.set(0, 0, 0);
        this.camera.position.set(0, 11.5, state.orientation === "white" ? 10.5 : -10.5);
        this.controls.target.set(0, 0, 0);
        this.controls.update();

        const offset = new THREE.Vector3().subVectors(this.camera.position, this.controls.target);
        const spherical = new THREE.Spherical().setFromVector3(offset);
        this.manualTheta = spherical.theta;
        this.manualPhi = spherical.phi;
      }
      this.updatePauseMenuTransform();
    }

    const moved = state.position.fen !== this.lastFen && this.lastFen !== null;
    this.lastFen = state.position.fen;

    if (moved && state.position.lastMove) {
      this.startSlidePiece(state.position.lastMove.from, state.position.lastMove.to);
    }

    // Jika animasi sedang berjalan (walaupun render dipanggil semula oleh Stockfish/UI),
    // kekalkan posisi animasi buah tersebut supaya tidak teleport!
    this.updateSlideAnimation(performance.now());
    this.draw();
  }

  destroy(): void {
    this.destroyed = true;
    if (this.pauseMenuVisible) {
      this.pauseMenuVisible = false;
      this.events.onPauseMenuVisibilityChange?.(false);
    }
    window.removeEventListener("keydown", this.onKeyDown);
    this.disableGyroscope();
    this.renderer.setAnimationLoop(null);
    this.renderer.xr.removeEventListener("sessionstart", this.onXRSessionStart);
    this.renderer.xr.removeEventListener("sessionend", this.onXRSessionEnd);
    const activeSession = this.renderer.xr.getSession();
    if (activeSession) void activeSession.end().catch(() => undefined);
    this.resizeObserver.disconnect();
    this.controls.dispose();
    this.coachMesh.geometry.dispose();
    this.coachTexture.dispose();
    this.coachMaterial.dispose();
    this.commentaryMesh.geometry.dispose();
    this.commentaryTexture.dispose();
    this.commentaryMaterial.dispose();
    this.pauseMenuMesh.geometry.dispose();
    this.pauseMenuTexture.dispose();
    this.pauseMenuMaterial.dispose();
    this.chess.dispose();
    this.renderer.dispose();
    this.canvasHolder.remove();
  }

  /** Creates the in-world Coach panel on the left side of the board. */
  private createCoachDisplay(): void {
    this.coachCanvas = document.createElement("canvas");
    this.coachCanvas.width = 1200;
    this.coachCanvas.height = 520;
    const context = this.coachCanvas.getContext("2d");
    if (!context) throw new Error("Could not create the 3D Coach canvas.");
    this.coachContext = context;

    this.coachTexture = new THREE.CanvasTexture(this.coachCanvas);
    this.coachTexture.colorSpace = THREE.SRGBColorSpace;
    this.coachMaterial = new THREE.MeshBasicMaterial({
      map: this.coachTexture,
      transparent: true,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.coachMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(7.5, 7.5 * this.coachCanvas.height / this.coachCanvas.width),
      this.coachMaterial,
    );

    // The board root is scaled to tabletop size in WebXR. Mirroring the
    // commentary panel's local placement keeps the two panels balanced.
    this.coachMesh.position.set(10.5, 5.2, 0.28);
    this.coachGroup.add(this.coachMesh);
    this.chess.root.add(this.coachGroup);
    this.coachGroup.visible = false;
  }

  /** Paints a responsive, scrollable list of sound moves onto the Coach texture. */
  private paintCoach(state: CoachBoardState): void {
    const ctx = this.coachContext;
    const width = this.coachCanvas.width;
    const margin = 54;
    const maxHeight = 1600;
    const minHeight = 520;
    const intro = "These are all sound moves. Pick the idea you like, or play any move of your own.";
    const message = state.error
      ? "The AI engine could not generate suggestions. Check the engine and try again."
      : !state.playersTurn
        ? "Your options will appear here on your turn."
        : state.loading
          ? "Working out your options…"
          : state.groups.length === 0
            ? "No suggestions for this position."
            : "";

    ctx.font = "600 52px Hanken Grotesk, Arial, sans-serif";
    const titleY = 104;
    ctx.font = "36px Hanken Grotesk, Arial, sans-serif";
    const introLines = this.wrapCanvasText(ctx, state.groups.length > 0 && state.playersTurn && !state.loading ? intro : message, width - margin * 2);
    const headerHeight = Math.max(205, 158 + introLines.length * 48);
    const bodyTop = headerHeight;

    type CoachLayout =
      | { kind: "group"; y: number; height: number; group: CandidateGroup }
      | { kind: "candidate"; index: number; y: number; height: number; candidate: CandidateGroup["candidates"][number]; reasonLines: string[]; ideaLabels: string[] };
    const layouts: CoachLayout[] = [];
    let contentY = bodyTop + 8;
    let candidateIndex = 0;

    if (state.playersTurn && !state.loading) {
      for (const group of state.groups) {
        layouts.push({ kind: "group", y: contentY, height: 62, group });
        contentY += 62;
        for (const candidate of group.candidates) {
          ctx.font = "34px Hanken Grotesk, Arial, sans-serif";
          const reasonLines = this.wrapCanvasText(ctx, candidate.reason, width - margin * 2 - 52).slice(0, 3);
          const ideaLabels = candidate.ideas.map((idea) => idea.replace(/([a-z])([A-Z])/g, "$1 $2"));
          const height = 32 + 48 + reasonLines.length * 42 + (ideaLabels.length > 0 ? 38 : 0) + 26;
          layouts.push({ kind: "candidate", index: candidateIndex, y: contentY, height, candidate, reasonLines, ideaLabels });
          candidateIndex += 1;
          contentY += height + 16;
        }
        contentY += 10;
      }
    }

    if (message) contentY = bodyTop + 105;
    const canvasHeight = Math.min(maxHeight, Math.max(minHeight, Math.ceil(contentY + 34)));
    if (this.coachCanvas.height !== canvasHeight) {
      this.coachCanvas.height = canvasHeight;
    }

    // Resize the 3D plane to the amount of content. It grows with the list,
    // then stops at a comfortable maximum and scrolls within that boundary.
    const planeHeight = 7.5 * canvasHeight / width;
    if (Math.abs(planeHeight - this.coachPlaneHeight) > 0.001) {
      this.coachMesh.geometry.dispose();
      this.coachMesh.geometry = new THREE.PlaneGeometry(7.5, planeHeight);
      this.coachPlaneHeight = planeHeight;
    }
    this.coachMesh.position.set(10.5, 5.2, 0.28);
    this.coachMesh.rotation.y = THREE.MathUtils.degToRad(-20);

    ctx.clearRect(0, 0, width, canvasHeight);
    ctx.save();
    ctx.shadowColor = "rgba(0, 0, 0, 0.32)";
    ctx.shadowBlur = 24;
    ctx.shadowOffsetY = 8;
    ctx.fillStyle = "#1c1e20";
    ctx.beginPath();
    this.roundRect(ctx, 14, 14, width - 28, canvasHeight - 28, 24);
    ctx.fill();
    ctx.restore();
    ctx.strokeStyle = "#3d3f42";
    ctx.lineWidth = 4;
    ctx.beginPath();
    this.roundRect(ctx, 16, 16, width - 32, canvasHeight - 32, 22);
    ctx.stroke();

    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = "#edeee9";
    ctx.font = "600 52px Hanken Grotesk, Arial, sans-serif";
    ctx.fillText("Coach", margin, titleY);
    ctx.fillStyle = "#babcb6";
    ctx.font = "36px Hanken Grotesk, Arial, sans-serif";
    let introY = 164;
    for (const line of introLines) {
      ctx.fillText(line, margin, introY);
      introY += 48;
    }
    if (state.groups.length > 0 && state.focusedIndex !== null) {
      ctx.fillStyle = "#00d5ff";
      ctx.font = "600 27px Hanken Grotesk, Arial, sans-serif";
      ctx.fillText("D-pad ↑/↓: browse    X: play move    O: return to board", margin, headerHeight - 12);
    }

    const bodyBottom = canvasHeight - 38;
    const viewportHeight = bodyBottom - bodyTop;
    const contentHeight = contentY - bodyTop;
    const maxScroll = Math.max(0, contentHeight - viewportHeight);
    let scrollOffset = 0;
    if (state.selectedMove) {
      const selected = layouts.find((item) => item.kind === "candidate" &&
        item.candidate.move.from === state.selectedMove?.from &&
        item.candidate.move.to === state.selectedMove?.to &&
        item.candidate.move.promotion === state.selectedMove?.promotion);
      if (selected) {
        if (selected.y - scrollOffset < bodyTop + 18) scrollOffset = selected.y - bodyTop - 18;
        if (selected.y + selected.height - scrollOffset > bodyBottom - 18) {
          scrollOffset = selected.y + selected.height - bodyBottom + 18;
        }
        scrollOffset = THREE.MathUtils.clamp(scrollOffset, 0, maxScroll);
      }
    }

    ctx.save();
    ctx.beginPath();
    ctx.rect(34, bodyTop, width - 68, viewportHeight);
    ctx.clip();
    ctx.translate(0, -scrollOffset);

    for (const item of layouts) {
      if (item.y + item.height < bodyTop + scrollOffset || item.y > bodyBottom + scrollOffset) continue;
      if (item.kind === "group") {
        ctx.fillStyle = "#edeee9";
        ctx.font = "600 29px Hanken Grotesk, Arial, sans-serif";
        ctx.fillText(item.group.label.toUpperCase(), margin, item.y + 39);
        ctx.textAlign = "right";
        ctx.fillStyle = "#babcb6";
        ctx.font = "30px Hanken Grotesk, Arial, sans-serif";
        const count = item.group.candidates.length;
        ctx.fillText(`${count} ${count === 1 ? "MOVE" : "MOVES"}`, width - margin, item.y + 39);
        ctx.textAlign = "left";
        ctx.strokeStyle = "#3d3f42";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(margin, item.y + 54);
        ctx.lineTo(width - margin, item.y + 54);
        ctx.stroke();
      } else {
        const isPreviewed = state.selectedMove?.from === item.candidate.move.from &&
          state.selectedMove?.to === item.candidate.move.to &&
          state.selectedMove?.promotion === item.candidate.move.promotion;
        const isFocused = item.index === state.focusedIndex;
        const isSelected = isPreviewed || isFocused;
        ctx.fillStyle = isSelected ? "#303d49" : "#292c2e";
        ctx.beginPath();
        this.roundRect(ctx, margin, item.y + 2, width - margin * 2, item.height - 4, 10);
        ctx.fill();
        ctx.strokeStyle = isFocused ? "#00e5ff" : isPreviewed ? "#86b7e8" : "#292c2e";
        ctx.lineWidth = isSelected ? 5 : 2;
        ctx.beginPath();
        this.roundRect(ctx, margin, item.y + 2, width - margin * 2, item.height - 4, 10);
        ctx.stroke();
        ctx.fillStyle = "#edeee9";
        ctx.font = "600 39px Hanken Grotesk, Arial, sans-serif";
        ctx.fillText(item.candidate.title, margin + 28, item.y + 52);
        ctx.fillStyle = "#babcb6";
        ctx.font = "34px Hanken Grotesk, Arial, sans-serif";
        let reasonY = item.y + 96;
        for (const line of item.reasonLines) {
          ctx.fillText(line, margin + 28, reasonY);
          reasonY += 42;
        }
        if (item.ideaLabels.length > 0) {
          ctx.fillStyle = "#c79f5a";
          ctx.font = "600 24px Hanken Grotesk, Arial, sans-serif";
          ctx.fillText(item.ideaLabels.join("  ·  ").toUpperCase(), margin + 28, item.y + item.height - 20);
        }
      }
    }
    ctx.restore();

    if (maxScroll > 0) {
      const trackX = width - 25;
      const trackY = bodyTop + 4;
      const trackHeight = viewportHeight - 8;
      const thumbHeight = Math.max(65, trackHeight * viewportHeight / contentHeight);
      const thumbY = trackY + (trackHeight - thumbHeight) * (scrollOffset / maxScroll);
      ctx.fillStyle = "#3d3f42";
      ctx.fillRect(trackX, trackY, 5, trackHeight);
      ctx.fillStyle = "#92969a";
      ctx.fillRect(trackX, thumbY, 5, thumbHeight);
    }

    this.coachTexture.needsUpdate = true;
  }

  /** Creates a canvas-textured speech bubble in the board's local 3D space. */
  private createCommentaryDisplay(): void {
    this.commentaryCanvas = document.createElement("canvas");
    this.commentaryCanvas.width = 1200;
    this.commentaryCanvas.height = 620;
    const context = this.commentaryCanvas.getContext("2d");
    if (!context) throw new Error("Could not create the 3D commentary canvas.");
    this.commentaryContext = context;

    this.commentaryTexture = new THREE.CanvasTexture(this.commentaryCanvas);
    this.commentaryTexture.colorSpace = THREE.SRGBColorSpace;
    this.commentaryMaterial = new THREE.MeshBasicMaterial({
      map: this.commentaryTexture,
      transparent: true,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.commentaryMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(4.6, 2.4),
      this.commentaryMaterial,
    );

    // Kept in board-local coordinates so it follows the board into WebXR.
    // These are deliberately first-pass values; we will tune them while testing in the headset.
    this.commentaryMesh.scale.set(2.2, 2.2, 1);
    this.commentaryMesh.position.set(-8.7, 5.2, 0.28);
    this.commentaryMesh.rotation.y = THREE.MathUtils.degToRad(20);
    this.commentaryGroup.add(this.commentaryMesh);
    this.chess.root.add(this.commentaryGroup);
    this.paintCommentary(null, false);
    this.commentaryGroup.visible = false;
  }

  /** Creates the in-world pause menu. It is sized consistently in desktop and WebXR. */
  private createPauseMenu(): void {
    this.pauseMenuCanvas = document.createElement("canvas");
    this.pauseMenuCanvas.width = 900;
    this.pauseMenuCanvas.height = 1120;
    const context = this.pauseMenuCanvas.getContext("2d");
    if (!context) throw new Error("Could not create the 3D pause menu canvas.");
    this.pauseMenuContext = context;

    this.pauseMenuTexture = new THREE.CanvasTexture(this.pauseMenuCanvas);
    this.pauseMenuTexture.colorSpace = THREE.SRGBColorSpace;
    this.pauseMenuMaterial = new THREE.MeshBasicMaterial({
      map: this.pauseMenuTexture,
      transparent: true,
      side: THREE.DoubleSide,
      depthWrite: false,
      depthTest: false,
      toneMapped: false,
    });
    this.pauseMenuMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(6.6, 6.6 * this.pauseMenuCanvas.height / this.pauseMenuCanvas.width),
      this.pauseMenuMaterial,
    );
    this.pauseMenuMesh.renderOrder = 100;
    this.pauseMenuGroup.add(this.pauseMenuMesh);
    this.chess.root.add(this.pauseMenuGroup);
    this.updatePauseMenuTransform();
    this.paintPauseMenu();
    this.pauseMenuGroup.visible = false;
  }

  /** Keeps the pause panel at roughly 80 x 95 cm regardless of the board's root scale. */
  private updatePauseMenuTransform(): void {
    if (!this.pauseMenuMesh) return;
    const rootScale = Math.max(this.chess.root.scale.x, 0.0001);
    const visualScale = 0.12 / rootScale;
    this.pauseMenuGroup.scale.setScalar(visualScale);
    const facing = this.orientation === "black" ? -1 : 1;
    this.pauseMenuGroup.position.set(0, 3.8 * visualScale, facing * 1.9 * visualScale);
    // In desktop view the camera moves to the opposite side for Black; in
    // WebXR the board root itself rotates. Counter-rotate the panel so its
    // text always faces the player instead of being mirrored or hidden.
    this.pauseMenuGroup.rotation.y = facing < 0 ? Math.PI : 0;
  }

  isPauseMenuOpen(): boolean {
    return this.pauseMenuVisible;
  }

  getControllerGamepad(): Gamepad | null {
    const xrSources = this.renderer.xr.getSession()?.inputSources as
      | Iterable<{ gamepad?: Gamepad }>
      | undefined;
    const xrGamepad = xrSources
      ? Array.from(xrSources, (source) => source.gamepad).find((gamepad): gamepad is Gamepad => Boolean(gamepad))
      : undefined;
    const connected = Array.from(navigator.getGamepads?.() ?? []).find((gamepad) => gamepad?.connected);
    return xrGamepad ?? connected ?? null;
  }

  private setPauseMenuVisible(visible: boolean): void {
    if (this.pauseMenuVisible === visible) return;
    this.pauseMenuVisible = visible;
    this.pauseMenuGroup.visible = visible;
    if (!this.renderer.xr.isPresenting) {
      if (visible) {
        this.pausePreviousControlsEnabled = this.controls.enabled;
        this.controls.enabled = false;
      } else {
        this.controls.enabled = this.pausePreviousControlsEnabled;
      }
    }
    if (visible) {
      this.pauseMenuPage = "main";
      this.pauseMenuIndex = 0;
      this.paintPauseMenu();
    }
    this.events.onPauseMenuVisibilityChange?.(visible);
    this.draw();
  }

  private togglePauseMenu(): void {
    this.setPauseMenuVisible(!this.pauseMenuVisible);
  }

  private handlePauseMenuBack(): void {
    if (!this.pauseMenuVisible) return;
    if (this.pauseMenuPage === "main") {
      this.setPauseMenuVisible(false);
      return;
    }
    this.pauseMenuPage = "main";
    this.pauseMenuIndex = 0;
    this.paintPauseMenu();
    this.draw();
  }

  private movePauseMenuSelection(direction: number): void {
    const count = this.pauseMenuPage === "main" ? 4
      : this.pauseMenuPage === "helper" ? 3
      : this.pauseMenuPage === "difficulty" ? 5
      : 2;
    this.pauseMenuIndex = (this.pauseMenuIndex + direction + count) % count;
    this.paintPauseMenu();
    this.draw();
  }

  private activatePauseMenuSelection(): void {
    if (!this.pauseMenuVisible) return;

    if (this.pauseMenuPage === "main") {
      switch (this.pauseMenuIndex) {
        case 0:
          this.setPauseMenuVisible(false);
          return;
        case 1:
          this.pauseMenuPage = "helper";
          this.pauseMenuIndex = 0;
          break;
        case 2:
          this.pauseMenuPage = "difficulty";
          this.pauseMenuIndex = 0;
          break;
        case 3:
          this.pauseMenuPage = "confirm";
          this.pauseMenuIndex = 1; // Cancel is the safe default.
          break;
      }
    } else if (this.pauseMenuPage === "helper") {
      if (this.pauseMenuIndex === 0) {
        this.events.onPauseMenuAction?.({ type: "set-helper", mode: "commenter" });
        this.pauseMenuPage = "main";
        this.pauseMenuIndex = 0;
      } else if (this.pauseMenuIndex === 1) {
        this.events.onPauseMenuAction?.({ type: "set-helper", mode: "coach" });
        this.pauseMenuPage = "main";
        this.pauseMenuIndex = 0;
      } else {
        this.pauseMenuPage = "main";
        this.pauseMenuIndex = 0;
      }
    } else if (this.pauseMenuPage === "difficulty") {
      const levels = ["adaptive", "beginner", "casual", "challenger"] as const;
      const level = levels[this.pauseMenuIndex];
      if (level) this.events.onPauseMenuAction?.({ type: "set-difficulty", level });
      this.pauseMenuPage = "main";
      this.pauseMenuIndex = 0;
    } else {
      if (this.pauseMenuIndex === 0) {
        // Reset the game and navigate to Learn. The game remains paused until
        // the menu closes, so an engine reply cannot fire during the transition.
        this.events.onPauseMenuAction?.({ type: "main-menu" });
        this.setPauseMenuVisible(false);
        const session = this.renderer.xr.getSession();
        if (session) void session.end().catch(() => undefined);
        return;
      }
      this.pauseMenuPage = "main";
      this.pauseMenuIndex = 0;
    }

    this.paintPauseMenu();
    this.draw();
  }

  private paintPauseMenu(): void {
    const ctx = this.pauseMenuContext;
    const canvas = this.pauseMenuCanvas;
    const width = canvas.width;
    const height = canvas.height;
    ctx.clearRect(0, 0, width, height);

    ctx.save();
    ctx.shadowColor = "rgba(0, 0, 0, 0.48)";
    ctx.shadowBlur = 34;
    ctx.shadowOffsetY = 12;
    ctx.fillStyle = "#202326";
    ctx.beginPath();
    this.roundRect(ctx, 18, 18, width - 36, height - 36, 30);
    ctx.fill();
    ctx.restore();

    ctx.strokeStyle = "#4b5158";
    ctx.lineWidth = 4;
    ctx.beginPath();
    this.roundRect(ctx, 20, 20, width - 40, height - 40, 28);
    ctx.stroke();

    const titles = {
      main: ["GAME PAUSED", "Take a break or adjust your game settings."],
      helper: ["CHOOSE HELPER", "Choose how the assistant supports your game."],
      difficulty: ["SET DIFFICULTY", "Choose the opponent's playing strength."],
      confirm: ["RETURN TO MAIN MENU?", "Your current game progress will be lost."],
    } as const;
    const [title, subtitle] = titles[this.pauseMenuPage];
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = "#00d5ff";
    ctx.font = "700 56px Hanken Grotesk, Arial, sans-serif";
    ctx.fillText(title, width / 2, 132);
    ctx.fillStyle = "#c5cbd1";
    ctx.font = "31px Hanken Grotesk, Arial, sans-serif";
    ctx.fillText(subtitle, width / 2, 190);

    const options = this.pauseMenuPage === "main"
      ? [
          ["Resume Game", "Continue playing"],
          ["Choose Helper", "Commentary only or Commentary + Coach"],
          ["Set Difficulty", "Adaptive, Beginner, Casual or Challenger"],
          ["Main Menu", "Leave the current game"],
        ]
      : this.pauseMenuPage === "helper"
        ? [
            ["Commentary Only", "Rate and explain each move after it is played"],
            ["Commentary + Coach", "Get suggested moves before you play"],
            ["Back", "Return to the pause menu"],
          ]
        : this.pauseMenuPage === "difficulty"
          ? [
              ["Adaptive", "Adjusts to your performance"],
              ["Beginner", "A more forgiving opponent"],
              ["Casual", "A balanced challenge"],
              ["Challenger", "A tougher opponent"],
              ["Back", "Return to the pause menu"],
            ]
          : [
              ["Yes, return to Main Menu", "Your current game will be reset"],
              ["Cancel", "Keep playing this game"],
            ];

    const rowTop = 248;
    const rowHeight = this.pauseMenuPage === "difficulty" ? 132 : 150;
    const rowGap = 18;
    options.forEach(([label, detail], index) => {
      const y = rowTop + index * (rowHeight + rowGap);
      const selected = index === this.pauseMenuIndex;
      ctx.fillStyle = selected ? "#263b4b" : "#2b2f33";
      ctx.beginPath();
      this.roundRect(ctx, 66, y, width - 132, rowHeight, 18);
      ctx.fill();
      ctx.strokeStyle = selected ? "#00c8ff" : "#454b51";
      ctx.lineWidth = selected ? 5 : 2;
      ctx.beginPath();
      this.roundRect(ctx, 66, y, width - 132, rowHeight, 18);
      ctx.stroke();
      ctx.textAlign = "left";
      ctx.fillStyle = selected ? "#ffffff" : "#edf0f2";
      ctx.font = "700 38px Hanken Grotesk, Arial, sans-serif";
      ctx.fillText(label, 104, y + 59);
      ctx.fillStyle = "#b9c1c8";
      ctx.font = "27px Hanken Grotesk, Arial, sans-serif";
      ctx.fillText(detail, 104, y + 104);
      ctx.textAlign = "center";
    });

    ctx.fillStyle = "#aeb7bf";
    ctx.font = "26px Hanken Grotesk, Arial, sans-serif";
    ctx.fillText("OPTIONS  Pause     ↑ ↓  Navigate     X  Select     O  Back", width / 2, 1062);
    this.pauseMenuTexture.needsUpdate = true;
  }

  private updatePauseMenuGamepad(now: number): void {
    if (this.canvasHolder.closest("[hidden]")) return;
    const gp = this.getControllerGamepad();
    if (!gp) return;

    const pausePressed = (gp.buttons[9]?.pressed ?? false) || (gp.buttons[16]?.pressed ?? false);
    if (pausePressed && !this.prevPauseButton) this.togglePauseMenu();
    this.prevPauseButton = pausePressed;

    const confirmPressed = gp.buttons[0]?.pressed ?? false;
    const cancelPressed = gp.buttons[1]?.pressed ?? false;

    if (this.pauseMenuVisible) {
      const up = (gp.buttons[12]?.pressed ?? false) || (gp.axes[1] ?? 0) < -0.55 || (gp.axes[7] ?? 0) < -0.55;
      const down = (gp.buttons[13]?.pressed ?? false) || (gp.axes[1] ?? 0) > 0.55 || (gp.axes[7] ?? 0) > 0.55;
      if (now - this.pauseMenuLastNavigation > 180) {
        if (up) {
          this.movePauseMenuSelection(-1);
          this.pauseMenuLastNavigation = now;
        } else if (down) {
          this.movePauseMenuSelection(1);
          this.pauseMenuLastNavigation = now;
        }
      }
      if (confirmPressed && !this.prevMenuConfirm) this.activatePauseMenuSelection();
      if (cancelPressed && !this.prevMenuCancel) this.handlePauseMenuBack();
    }

    this.prevMenuConfirm = confirmPressed;
    this.prevMenuCancel = cancelPressed;
    if (!(gp.buttons[12]?.pressed || gp.buttons[13]?.pressed || Math.abs(gp.axes[1] ?? 0) > 0.55 || Math.abs(gp.axes[7] ?? 0) > 0.55)) {
      this.pauseMenuLastNavigation = 0;
    }
  }

  private onKeyDown = (event: KeyboardEvent): void => {
    if (this.canvasHolder.closest("[hidden]")) return;
    if (event.code === "Escape") {
      event.preventDefault();
      if (this.pauseMenuVisible) this.handlePauseMenuBack();
      else this.togglePauseMenu();
      return;
    }
    if (!this.pauseMenuVisible) return;
    if (event.code === "ArrowUp") {
      event.preventDefault();
      this.movePauseMenuSelection(-1);
    } else if (event.code === "ArrowDown") {
      event.preventDefault();
      this.movePauseMenuSelection(1);
    } else if (event.code === "Enter" || event.code === "Space") {
      event.preventDefault();
      this.activatePauseMenuSelection();
    }
  };

  /** Paints the current line of commentary onto the speech-bubble texture. */
  private paintCommentary(comment: MoveComment | null, thinking: boolean): void {
    const ctx = this.commentaryContext;
    const width = this.commentaryCanvas.width;
    ctx.clearRect(0, 0, width, this.commentaryCanvas.height);

    // A small downward tail points toward where the speaker character can be added later.
    ctx.save();
    ctx.shadowColor = "rgba(12, 20, 32, 0.20)";
    ctx.shadowBlur = 24;
    ctx.shadowOffsetY = 10;
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.moveTo(230, 505);
    ctx.lineTo(270, 590);
    ctx.lineTo(345, 505);
    ctx.closePath();
    ctx.fill();
    ctx.beginPath();
    this.roundRect(ctx, 22, 18, width - 44, 500, 38);
    ctx.fill();
    ctx.restore();

    ctx.strokeStyle = "#dce2e9";
    ctx.lineWidth = 5;
    ctx.beginPath();
    this.roundRect(ctx, 22, 18, width - 44, 500, 38);
    ctx.stroke();

    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = "#657184";
    ctx.font = "700 30px Arial, sans-serif";
    ctx.fillText("COMMENTARY", 72, 82);

    if (thinking) {
      ctx.fillStyle = "#172033";
      ctx.font = "600 48px Arial, sans-serif";
      ctx.fillText("Analysing your move...", 72, 190);
      ctx.fillStyle = "#657184";
      ctx.font = "36px Arial, sans-serif";
      ctx.fillText("A quick explanation will appear here.", 72, 255);
      this.commentaryTexture.needsUpdate = true;
      return;
    }

    if (!comment) {
      ctx.fillStyle = "#172033";
      ctx.font = "600 48px Arial, sans-serif";
      ctx.fillText("Make your move.", 72, 190);
      ctx.fillStyle = "#657184";
      ctx.font = "36px Arial, sans-serif";
      ctx.fillText("I will explain what happened on the board.", 72, 255);
      this.commentaryTexture.needsUpdate = true;
      return;
    }

    ctx.fillStyle = "#657184";
    ctx.font = "36px Arial, sans-serif";
    ctx.fillText(`Move ${comment.moveNumber}  ·  ${comment.san}`, 72, 145);

    const ratingColours: Record<MoveComment["rating"], string> = {
      sacrifice: "#9a6b20",
      best: "#24845c",
      good: "#24845c",
      inaccuracy: "#a97825",
      mistake: "#bd6428",
      blunder: "#bd3d3d",
    };
    ctx.fillStyle = ratingColours[comment.rating];
    ctx.font = "700 42px Arial, sans-serif";
    ctx.fillText(comment.ratingLabel.toUpperCase(), 72, 205);

    ctx.fillStyle = "#172033";
    ctx.font = "42px Arial, sans-serif";
    const sentences = comment.text.length > 0 ? comment.text : ["A solid move."];
    const lines: string[] = [];
    for (const sentence of sentences) lines.push(...this.wrapCanvasText(ctx, sentence, 1040));
    const maxLines = 6;
    const visibleLines = lines.slice(0, maxLines);
    let y = 285;
    for (const line of visibleLines) {
      ctx.fillText(line, 72, y);
      y += 57;
    }
    if (lines.length > maxLines) {
      ctx.fillStyle = "#657184";
      ctx.font = "30px Arial, sans-serif";
      ctx.fillText("More feedback is available in the move review.", 72, 490);
    }

    this.commentaryTexture.needsUpdate = true;
  }

  private roundRect(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    width: number,
    height: number,
    radius: number,
  ): void {
    const r = Math.min(radius, width / 2, height / 2);
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + width - r, y);
    ctx.quadraticCurveTo(x + width, y, x + width, y + r);
    ctx.lineTo(x + width, y + height - r);
    ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
    ctx.lineTo(x + r, y + height);
    ctx.quadraticCurveTo(x, y + height, x, y + height - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  private wrapCanvasText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
    const words = text.split(/\s+/);
    const lines: string[] = [];
    let line = "";
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (line && ctx.measureText(candidate).width > maxWidth) {
        lines.push(line);
        line = word;
      } else {
        line = candidate;
      }
    }
    if (line) lines.push(line);
    return lines;
  }

  private addLights(): void {
    this.scene.add(new THREE.AmbientLight(0xffffff, 0.75));
    const sun = new THREE.DirectionalLight(0xffffff, 1.6);
    sun.position.set(5, 12, 6);
    sun.castShadow = true;
    sun.shadow.mapSize.set(1024, 1024);
    sun.shadow.camera.left = -6;
    sun.shadow.camera.right = 6;
    sun.shadow.camera.top = 6;
    sun.shadow.camera.bottom = -6;
    this.scene.add(sun);
  }

  private draw(): void {
    const width = this.canvasHolder.clientWidth;
    const height = this.canvasHolder.clientHeight || width;
    if (width === 0 || height === 0) return;

    if (this.renderer.xr.isPresenting) {
      // Three.js automatically renders both tracked eye views for WebXR.
      this.renderer.setScissorTest(false);
      this.renderer.render(this.scene, this.camera);
    } else if (!this.vrMode) {
      this.renderer.setScissorTest(false);
      this.renderer.setViewport(0, 0, width, height);
      this.renderer.render(this.scene, this.camera);
    } else {
      this.scene.updateMatrixWorld();
      if (this.camera.parent === null) this.camera.updateMatrixWorld();
      this.stereoCamera.update(this.camera);

      const halfW = width / 2;
      this.renderer.setScissorTest(true);

      this.renderer.setScissor(0, 0, halfW, height);
      this.renderer.setViewport(0, 0, halfW, height);
      this.renderer.render(this.scene, this.stereoCamera.cameraL);

      this.renderer.setScissor(halfW, 0, halfW, height);
      this.renderer.setViewport(halfW, 0, halfW, height);
      this.renderer.render(this.scene, this.stereoCamera.cameraR);

      this.renderer.setScissorTest(false);
    }
  }

  private resize(): void {
    const width = this.canvasHolder.clientWidth;
    const height = document.fullscreenElement === this.canvasHolder
      ? this.canvasHolder.clientHeight
      : width;
    if (width === 0 || height === 0) return;

    if (!this.renderer.xr.isPresenting) {
      this.camera.aspect = this.vrMode ? (width / 2) / height : width / height;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(width, height);
    }
    this.draw();
  }

  /** Mulakan rekod animasi pergerakan buah catur */
  private startSlidePiece(from: string, to: string): void {
    const piece = this.chess.pieceOn(to);
    if (!piece) return;

    const start = squareCentre(from);
    const end = squareCentre(to);
    const distance = Math.hypot(end.x - start.x, end.z - start.z);
    const liftHeight = Math.min(0.85, 0.25 + distance * 0.08);

    this.activeSlide = {
      to,
      start,
      end,
      baseY: 0,
      liftHeight,
      startedAt: performance.now(),
    };
  }

  /** Kemas kini kedudukan buah yang sedang meluncur pada setiap frame */
  private updateSlideAnimation(now: number): boolean {
    if (!this.activeSlide) return false;

    const { to, start, end, baseY, liftHeight, startedAt } = this.activeSlide;
    const piece = this.chess.pieceOn(to);
    if (!piece) {
      this.activeSlide = null;
      return false;
    }

    const progress = Math.min(1, (now - startedAt) / MOVE_ANIMATION_MS);
    // Smooth Quintic Ease-Out + Parabolic Lift
    const eased = 1 - Math.pow(1 - progress, 3);

    piece.position.x = start.x + (end.x - start.x) * eased;
    piece.position.z = start.z + (end.z - start.z) * eased;
    piece.position.y = baseY + Math.sin(progress * Math.PI) * liftHeight;

    if (progress >= 1) {
      piece.position.set(end.x, baseY, end.z);
      this.activeSlide = null;
    }
    return true;
  }

  private startContinuousLoop(): void {
    // setAnimationLoop lets Three.js use the headset's XR frame timing when
    // immersive VR is active, while continuing to animate normally on desktop.
    this.renderer.setAnimationLoop((now) => {
      if (this.destroyed) return;

      let needsRedraw = false;

      // 1. Animate a piece that has just moved.
      if (this.updateSlideAnimation(now)) {
        needsRedraw = true;
      }

      // 2. Pulse the 3D controller cursor.
      if (this.cursorMesh.visible) {
        const scale = 1 + Math.sin(now * 0.007) * 0.08;
        this.cursorMesh.scale.set(scale, 1, scale);
        needsRedraw = true;
      }

      // 3. Pause menu input is shared by desktop 3D, VR Box and immersive WebXR.
      this.updatePauseMenuGamepad(now);

      // 4. Keep the existing PS4 right-stick camera orbit for desktop/VR Box.
      // In WebXR, head tracking controls the view, so do not fight it.
      if (!this.renderer.xr.isPresenting && !this.pauseMenuVisible) {
        const gamepads = navigator.getGamepads ? navigator.getGamepads() : [];
        const gp = gamepads.find((g) => g && g.connected);

        if (gp) {
          const r3Pressed = gp.buttons[11]?.pressed ?? false;
          if (r3Pressed && !this.prevR3Pressed) {
            this.toggleVrMode();
          }
          this.prevR3Pressed = r3Pressed;

          const rightStickX = gp.axes[2] ?? 0;
          const rightStickY = gp.axes[3] ?? 0;
          const DEADZONE = 0.2;

          if (Math.abs(rightStickX) > DEADZONE || Math.abs(rightStickY) > DEADZONE) {
            const offset = new THREE.Vector3().subVectors(this.camera.position, this.controls.target);
            const spherical = new THREE.Spherical().setFromVector3(offset);
            this.manualTheta = spherical.theta - this.gyroTheta;
            this.manualPhi = spherical.phi - this.gyroPhi;

            if (Math.abs(rightStickX) > DEADZONE) {
              this.manualTheta -= rightStickX * 0.035;
            }
            if (Math.abs(rightStickY) > DEADZONE) {
              this.manualPhi = Math.max(
                this.controls.minPolarAngle,
                Math.min(this.controls.maxPolarAngle, this.manualPhi + rightStickY * 0.025),
              );
            }

            this.applyCameraAngles();
            needsRedraw = false; // applyCameraAngles already called draw().
          }
        }

        if (!this.vrMode && this.controls.update()) {
          needsRedraw = true;
        }
      }

      // WebXR requires rendering on every XR animation frame so the renderer
      // can draw both eyes using the headset's current tracked pose.
      if (this.renderer.xr.isPresenting) {
        this.draw();
      } else if (needsRedraw) {
        this.draw();
      }
    });
  }

  private onPointerDown = (event: PointerEvent): void => {
    this.pointerDown = { x: event.clientX, y: event.clientY };
  };

  private onPointerUp = (event: PointerEvent): void => {
    const down = this.pointerDown;
    this.pointerDown = null;
    if (!down || event.button !== 0) return;
    if (Math.hypot(event.clientX - down.x, event.clientY - down.y) > CLICK_TOLERANCE_PX) return;

    const box = this.renderer.domElement.getBoundingClientRect();
    const pointer = new THREE.Vector2(
      ((event.clientX - box.left) / box.width) * 2 - 1,
      -((event.clientY - box.top) / box.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(pointer, this.camera);
    const square = this.chess.pick(this.raycaster);
    if (square) this.events.onPick(square);
  };
}