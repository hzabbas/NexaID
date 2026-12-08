import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type WheelEvent,
} from 'react';
import { ChevronLeft, ChevronRight, Download, Share2, X } from 'lucide-react';
import type { PlatformId } from '../types';
import { downloadImage, shareImage } from '../lib/share';

export interface AvatarImage {
  src: string;
  label?: string;
  fileName?: string;
}

export interface AvatarPreviewTarget {
  images: AvatarImage[];
  title: string;
  platform: PlatformId;
}

interface AvatarLightboxProps {
  target: AvatarPreviewTarget | null;
  onClose: () => void;
}

const MIN_SCALE = 1;
const MAX_SCALE = 5;
const WHEEL_STEP = 0.3;

function clampScale(value: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, Number(value.toFixed(3))));
}

interface GestureStart {
  distance: number;
  scale: number;
  offset: { x: number; y: number };
  midpoint: { x: number; y: number };
}

export function AvatarLightbox({ target, onClose }: AvatarLightboxProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const gestureRef = useRef<GestureStart | null>(null);
  const dragOriginRef = useRef<{
    x: number;
    y: number;
    startOffsetX: number;
    startOffsetY: number;
  } | null>(null);
  const swipeOriginRef = useRef<{ x: number; y: number } | null>(null);

  const [index, setIndex] = useState(0);
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [interacting, setInteracting] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  const images = target?.images ?? [];
  const total = images.length;
  const current = images[Math.min(index, Math.max(0, total - 1))];

  const resetView = useCallback(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
    setDragging(false);
    setInteracting(false);
    gestureRef.current = null;
    dragOriginRef.current = null;
    swipeOriginRef.current = null;
    pointersRef.current.clear();
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (target) {
      setIndex(0);
      resetView();
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [target, resetView]);

  useEffect(() => {
    resetView();
    setFeedback(null);
  }, [index, resetView]);

  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(null), 1800);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  /** Keeps the image from being panned completely outside the stage. */
  const clampOffset = useCallback(
    (next: { x: number; y: number }, nextScale: number): { x: number; y: number } => {
      const rect = stageRef.current?.getBoundingClientRect();
      if (!rect || nextScale <= 1) return { x: 0, y: 0 };
      const maxX = (rect.width * (nextScale - 1)) / 2;
      const maxY = (rect.height * (nextScale - 1)) / 2;
      return {
        x: Math.min(maxX, Math.max(-maxX, next.x)),
        y: Math.min(maxY, Math.max(-maxY, next.y)),
      };
    },
    []
  );

  const applyScale = useCallback(
    (nextScale: number) => {
      const clamped = clampScale(nextScale);
      setScale(clamped);
      setOffset((previous) => clampOffset(previous, clamped));
    },
    [clampOffset]
  );

  const goTo = useCallback(
    (nextIndex: number) => {
      if (total === 0) return;
      setIndex((nextIndex + total) % total);
    },
    [total]
  );

  const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    applyScale(scale + (event.deltaY < 0 ? WHEEL_STEP : -WHEEL_STEP));
  };

  const handleDoubleClick = () => {
    if (scale > 1) {
      setScale(1);
      setOffset({ x: 0, y: 0 });
    } else {
      setScale(2.5);
    }
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    // Navigation buttons live inside the stage; gesture capture must not swallow their clicks.
    if ((event.target as HTMLElement).closest('button')) return;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // A pointer that is already gone cannot be captured; the gesture still works via events.
    }
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    setInteracting(true);

    if (pointersRef.current.size === 2) {
      const [first, second] = [...pointersRef.current.values()];
      gestureRef.current = {
        distance: Math.hypot(first.x - second.x, first.y - second.y),
        scale,
        offset,
        midpoint: { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 },
      };
      swipeOriginRef.current = null;
      setDragging(false);
      return;
    }

    if (pointersRef.current.size === 1) {
      swipeOriginRef.current = { x: event.clientX, y: event.clientY };
      if (scale > 1) {
        setDragging(true);
        dragOriginRef.current = {
          x: event.clientX,
          y: event.clientY,
          startOffsetX: offset.x,
          startOffsetY: offset.y,
        };
      }
    }
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(event.pointerId)) return;
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

    const gesture = gestureRef.current;
    if (gesture && pointersRef.current.size >= 2) {
      const [first, second] = [...pointersRef.current.values()];
      const distance = Math.hypot(first.x - second.x, first.y - second.y);
      const midpoint = { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 };
      const nextScale = clampScale(gesture.scale * (distance / Math.max(1, gesture.distance)));
      setScale(nextScale);
      setOffset(
        clampOffset(
          {
            x: gesture.offset.x + (midpoint.x - gesture.midpoint.x),
            y: gesture.offset.y + (midpoint.y - gesture.midpoint.y),
          },
          nextScale
        )
      );
      return;
    }

    const origin = dragOriginRef.current;
    if (!dragging || !origin) return;
    setOffset(
      clampOffset(
        {
          x: origin.startOffsetX + (event.clientX - origin.x),
          y: origin.startOffsetY + (event.clientY - origin.y),
        },
        scale
      )
    );
  };

  const handlePointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    const remaining = pointersRef.current.size;
    const swipeOrigin = swipeOriginRef.current;

    // A horizontal swipe on the unzoomed image moves to the next/previous photo.
    if (remaining === 1 && swipeOrigin && scale <= 1) {
      const dx = event.clientX - swipeOrigin.x;
      const dy = event.clientY - swipeOrigin.y;
      if (Math.abs(dx) > 60 && Math.abs(dy) < 60) {
        goTo(index + (dx < 0 ? 1 : -1));
      }
    }

    pointersRef.current.delete(event.pointerId);
    if (pointersRef.current.size < 2) gestureRef.current = null;

    if (pointersRef.current.size === 0) {
      setDragging(false);
      setInteracting(false);
      dragOriginRef.current = null;
      swipeOriginRef.current = null;
    } else if (pointersRef.current.size === 1) {
      const [point] = [...pointersRef.current.values()];
      dragOriginRef.current = {
        x: point.x,
        y: point.y,
        startOffsetX: offset.x,
        startOffsetY: offset.y,
      };
      setDragging(scale > 1);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      goTo(index + 1);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      goTo(index - 1);
    } else if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      applyScale(scale + WHEEL_STEP);
    } else if (event.key === '-') {
      event.preventDefault();
      applyScale(scale - WHEEL_STEP);
    } else if (event.key === '0') {
      event.preventDefault();
      setScale(1);
      setOffset({ x: 0, y: 0 });
    }
  };

  const platformLabel =
    target?.platform === 'telegram'
      ? 'Telegram'
      : target?.platform === 'whatsapp'
        ? 'WhatsApp'
        : target?.platform === 'bale'
          ? 'Bale'
          : 'Rubika';
  const fileName = current?.fileName || `nexaid-${target?.platform ?? 'profile'}-${index + 1}.jpg`;

  const handleDownload = () => {
    if (!current) return;
    downloadImage(fileName, current.src);
    setFeedback('Saved');
  };

  const handleShare = async () => {
    if (!current) return;
    await shareImage(fileName, current.src);
    setFeedback('Shared');
  };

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
      {target && current && (
        <div className="lightbox-shell">
          <div className="lightbox-toolbar">
            <div style={{ minWidth: 0 }}>
              <h1 id="lightbox-title" className="dialog-title" style={{ fontSize: '1.05rem' }}>
                {target.title}
              </h1>
              <span className="field-hint">
                {platformLabel} Profile Photo
                {total > 1 ? ` · ${index + 1} of ${total}` : ''}
              </span>
            </div>

            <div className="lightbox-controls" role="group" aria-label="Image actions">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={handleDownload}
                aria-label="Download this profile photo"
                title="Download"
              >
                <Download size={16} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void handleShare()}
                aria-label="Share this profile photo"
                title="Share"
              >
                <Share2 size={16} aria-hidden="true" />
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
            ref={stageRef}
            className={`lightbox-stage ${scale > 1 ? 'is-zoomed' : ''} ${dragging ? 'is-dragging' : ''}`}
            onWheel={handleWheel}
            onDoubleClick={handleDoubleClick}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerEnd}
            onPointerCancel={handlePointerEnd}
          >
            <img
              src={current.src}
              alt={`${target.title} ${current.label ?? 'profile photo'} on ${platformLabel}`}
              className="lightbox-image"
              draggable={false}
              style={{
                transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`,
                transition: interacting ? 'none' : 'transform 0.14s ease-out',
              }}
            />

            {total > 1 && (
              <>
                <button
                  type="button"
                  className="lightbox-nav prev"
                  onClick={() => goTo(index - 1)}
                  aria-label="Previous profile photo"
                >
                  <ChevronLeft size={20} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="lightbox-nav next"
                  onClick={() => goTo(index + 1)}
                  aria-label="Next profile photo"
                >
                  <ChevronRight size={20} aria-hidden="true" />
                </button>
              </>
            )}
          </div>

          {total > 1 && (
            <div className="lightbox-thumbs" role="group" aria-label="Profile photos">
              {images.map((image, imageIndex) => (
                <button
                  key={`${imageIndex}-${image.src.slice(-24)}`}
                  type="button"
                  className={`lightbox-thumb ${imageIndex === index ? 'active' : ''}`}
                  onClick={() => setIndex(imageIndex)}
                  aria-label={image.label ?? `Profile photo ${imageIndex + 1}`}
                  aria-pressed={imageIndex === index}
                >
                  <img src={image.src} alt="" />
                </button>
              ))}
            </div>
          )}

          <p className="lightbox-hint">
            Pinch or scroll to zoom · Double-tap to reset · Drag to pan
            {total > 1 ? ' · Swipe or use ← → for more photos' : ''}
            {feedback ? ` · ${feedback}` : ''}
          </p>
        </div>
      )}
    </dialog>
  );
}
