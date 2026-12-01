import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type WheelEvent,
} from 'react';
import { RotateCcw, X, ZoomIn, ZoomOut } from 'lucide-react';
import type { PlatformId } from '../types';

export interface AvatarPreviewTarget {
  src: string;
  title: string;
  platform: PlatformId;
}

interface AvatarLightboxProps {
  target: AvatarPreviewTarget | null;
  onClose: () => void;
}

const MIN_SCALE = 1;
const MAX_SCALE = 4;
const ZOOM_STEP = 0.4;

function clampScale(value: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, Number(value.toFixed(2))));
}

export function AvatarLightbox({ target, onClose }: AvatarLightboxProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const dragOriginRef = useRef<{ x: number; y: number; startOffsetX: number; startOffsetY: number } | null>(
    null
  );

  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);

  const resetView = useCallback(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
    setDragging(false);
    dragOriginRef.current = null;
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (target && !dialog.open) {
      resetView();
      dialog.showModal();
    } else if (!target && dialog.open) {
      dialog.close();
    }
  }, [target, resetView]);

  const applyScale = useCallback((nextScale: number) => {
    const clamped = clampScale(nextScale);
    setScale(clamped);
    if (clamped <= 1) {
      setOffset({ x: 0, y: 0 });
    }
  }, []);

  const handleWheel = (e: WheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    const delta = e.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP;
    applyScale(scale + delta);
  };

  const handleDoubleClick = () => {
    if (scale > 1) {
      resetView();
    } else {
      setScale(2.5);
    }
  };

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (scale <= 1) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
    dragOriginRef.current = {
      x: e.clientX,
      y: e.clientY,
      startOffsetX: offset.x,
      startOffsetY: offset.y,
    };
  };

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragging || !dragOriginRef.current) return;
    const dx = e.clientX - dragOriginRef.current.x;
    const dy = e.clientY - dragOriginRef.current.y;
    setOffset({
      x: dragOriginRef.current.startOffsetX + dx,
      y: dragOriginRef.current.startOffsetY + dy,
    });
  };

  const handlePointerEnd = () => {
    setDragging(false);
    dragOriginRef.current = null;
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDialogElement>) => {
    if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      applyScale(scale + ZOOM_STEP);
    } else if (e.key === '-') {
      e.preventDefault();
      applyScale(scale - ZOOM_STEP);
    } else if (e.key === '0') {
      e.preventDefault();
      resetView();
    }
  };

  const platformLabel = target?.platform === 'telegram' ? 'Telegram' : 'WhatsApp';

  return (
    <dialog
      ref={dialogRef}
      className="nexa-dialog nexa-lightbox"
      closedby="any"
      aria-labelledby="lightbox-title"
      onKeyDown={handleKeyDown}
      onClose={() => {
        if (dialogRef.current) dialogRef.current.returnValue = '';
        resetView();
        onClose();
      }}
    >
      {target && (
        <div className="lightbox-shell">
          <div className="lightbox-toolbar">
            <div style={{ minWidth: 0 }}>
              <h1 id="lightbox-title" className="dialog-title" style={{ fontSize: '1.05rem' }}>
                {target.title}
              </h1>
              <span className="field-hint">{platformLabel} Profile Photo</span>
            </div>

            <div className="lightbox-controls" role="group" aria-label="Image zoom controls">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => applyScale(scale - ZOOM_STEP)}
                disabled={scale <= MIN_SCALE}
                aria-label="Zoom out"
                title="Zoom out (-)"
              >
                <ZoomOut size={16} aria-hidden="true" />
              </button>

              <span className="zoom-readout" aria-live="polite">
                {Math.round(scale * 100)}%
              </span>

              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => applyScale(scale + ZOOM_STEP)}
                disabled={scale >= MAX_SCALE}
                aria-label="Zoom in"
                title="Zoom in (+)"
              >
                <ZoomIn size={16} aria-hidden="true" />
              </button>

              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={resetView}
                disabled={scale === 1 && offset.x === 0 && offset.y === 0}
                aria-label="Reset zoom"
                title="Reset (0)"
              >
                <RotateCcw size={16} aria-hidden="true" />
              </button>

              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={onClose}
                aria-label="Close profile photo viewer"
                autoFocus
              >
                <X size={16} aria-hidden="true" />
              </button>
            </div>
          </div>

          <div
            className={`lightbox-stage ${scale > 1 ? 'is-zoomed' : ''} ${dragging ? 'is-dragging' : ''}`}
            onWheel={handleWheel}
            onDoubleClick={handleDoubleClick}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerEnd}
            onPointerCancel={handlePointerEnd}
          >
            <img
              src={target.src}
              alt={`${target.title} full-size ${platformLabel} profile`}
              className="lightbox-image"
              draggable={false}
              style={{
                transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`,
                transition: dragging ? 'none' : 'transform 0.14s ease-out',
              }}
            />
          </div>

          <p className="lightbox-hint">
            Scroll or press +/- to zoom • Double-click to toggle 250% • Drag to pan when zoomed
          </p>
        </div>
      )}
    </dialog>
  );
}
