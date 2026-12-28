/** Two fingers zoom and move the picture; one finger is passed on for tapping or painting. */
export interface PointerUse {
  /** False leaves the finger to the page, so it scrolls. */
  active(): boolean;
  down(x: number, y: number): void;
  move(x: number, y: number): void;
  up(): void;
  /** A second finger landed: forget what the first one began. */
  cancel(): void;
}

export class Zoom {
  private scale = 1;
  private x = 0;
  private y = 0;
  private fingers = new Map<number, { x: number; y: number }>();
  private pinching = false;

  constructor(private view: HTMLElement, private stage: HTMLElement, use: PointerUse) {
    /** Position in 0..1 picture coordinates; the box already includes the zoom. */
    const at = (e: PointerEvent): [number, number] => {
      const box = view.getBoundingClientRect();
      return [(e.clientX - box.left) / box.width, (e.clientY - box.top) / box.height];
    };
    stage.addEventListener('pointerdown', (e) => {
      if (!use.active() || (e.target !== view && !this.fingers.size)) return;
      stage.setPointerCapture(e.pointerId);
      this.fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.fingers.size === 1) use.down(...at(e));
      else {
        if (!this.pinching) use.cancel();
        this.pinching = true;
      }
    });
    stage.addEventListener('pointermove', (e) => {
      const old = this.fingers.get(e.pointerId);
      if (!old) return;
      if (!this.pinching) {
        use.move(...at(e));
        return;
      }
      if (this.fingers.size < 2) return;
      const other = [...this.fingers].find(([id]) => id !== e.pointerId)![1];
      const span = (p: { x: number; y: number }) => Math.hypot(p.x - other.x, p.y - other.y);
      const now = { x: e.clientX, y: e.clientY };
      const box = stage.getBoundingClientRect();
      const mid = { x: (now.x + other.x) / 2 - box.left - box.width / 2, y: (now.y + other.y) / 2 - box.top - box.height / 2 };
      const scale = Math.max(1, Math.min(8, (this.scale * span(now)) / Math.max(1, span(old))));
      const by = scale / this.scale;
      this.x = mid.x - (mid.x - this.x) * by + (now.x - old.x) / 2;
      this.y = mid.y - (mid.y - this.y) * by + (now.y - old.y) / 2;
      this.scale = scale;
      this.fingers.set(e.pointerId, now);
      this.apply();
    });
    const lift = (e: PointerEvent) => {
      if (!this.fingers.delete(e.pointerId) || this.fingers.size) return;
      if (!this.pinching) {
        if (e.type === 'pointercancel') use.cancel();
        else use.up();
      }
      this.pinching = false;
    };
    stage.addEventListener('pointerup', lift);
    stage.addEventListener('pointercancel', lift);
  }

  reset(): void {
    this.scale = 1;
    this.x = this.y = 0;
    this.apply();
  }

  private apply(): void {
    const limitX = (this.stage.clientWidth * (this.scale - 1)) / 2;
    const limitY = (this.stage.clientHeight * (this.scale - 1)) / 2;
    this.x = Math.max(-limitX, Math.min(limitX, this.x));
    this.y = Math.max(-limitY, Math.min(limitY, this.y));
    this.view.style.transform = this.scale === 1 ? '' : `translate(${this.x}px, ${this.y}px) scale(${this.scale})`;
  }
}
