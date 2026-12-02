import { useLayoutEffect, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';

interface PopoverProps {
  anchor: RefObject<HTMLElement | null>;
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  label: string;
  /** Preferred horizontal alignment to the anchor. */
  align?: 'center' | 'start' | 'end';
  className?: string;
  /** Changes whenever the anchor moves (re-places an open popover). */
  revision?: string | number;
}

const MARGIN = 8;
const GAP = 10;

/**
 * Anchored floating panel: opens below its anchor (above when there's no room, e.g. a bottom
 * toolbar on phones), stays inside the window, closes on outside press, Escape or resize.
 */
export function Popover({ anchor, open, onClose, children, label, align = 'center', className, revision }: PopoverProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; arrow: number; above: boolean } | null>(null);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const place = () => {
      const a = anchor.current?.getBoundingClientRect();
      const panel = panelRef.current;
      if (!a || !panel) return;
      const w = panel.offsetWidth;
      const h = panel.offsetHeight;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const center = a.left + a.width / 2;
      let left = align === 'start' ? a.left : align === 'end' ? a.right - w : center - w / 2;
      left = Math.max(MARGIN, Math.min(vw - w - MARGIN, left));
      const below = a.bottom + GAP;
      const above = below + h > vh - MARGIN && a.top - GAP - h >= MARGIN;
      const top = above ? a.top - GAP - h : Math.min(below, Math.max(MARGIN, vh - h - MARGIN));
      setPos({ left, top, arrow: Math.max(14, Math.min(w - 14, center - left)), above });
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [open, anchor, align, revision]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      const target = e.target as Node;
      if (panelRef.current?.contains(target) || anchor.current?.contains(target)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('pointerdown', onPointer, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('pointerdown', onPointer, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open, onClose, anchor]);

  if (!open) return null;
  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-label={label}
      className={`popover${pos?.above ? ' popover--above' : ''}${className ? ` ${className}` : ''}`}
      style={{
        left: pos?.left ?? -9999,
        top: pos?.top ?? -9999,
        visibility: pos ? 'visible' : 'hidden',
        ['--arrow-x' as string]: `${pos?.arrow ?? 0}px`,
      }}
    >
      {children}
    </div>,
    document.body,
  );
}
