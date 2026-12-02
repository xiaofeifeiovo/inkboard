import { useCallback, useRef, useState } from 'react';
import type { AiController } from '../ai/controller';
import type { AppStore, UiSnapshot } from '../model/store';
import { modKey, MenuItem } from './AppMenu';
import { copy } from './copy';
import { AiIcon, BlocksIcon, ChevronDownIcon, DocumentIcon, FormulaIcon, SettingsIcon } from './icons';
import { Popover } from './Popover';
import { keepFocus } from './ToolPopovers';
import { useAi, useAiSettings } from './useAi';

/** 「AI 转换」: 局部转换, 全局转换, 识别分块类型 / AI 识别分块, AI 设置… */
export function AiMenu({ ai, store, ui }: { ai: AiController; store: AppStore; ui: UiSnapshot }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const snapshot = useAi(ai);
  const settings = useAiSettings(ai);
  const busy = snapshot.job !== null;
  const run = (fn: () => void) => () => {
    setOpen(false);
    fn();
  };
  const aiAssisted = settings.segmentationMode === 'aiAssisted';

  return (
    <div ref={anchor} className={`split-button ai-menu${open ? ' is-open' : ''}${ui.capturingFormula ? ' is-active' : ''}`}>
      <button
        type="button"
        className="split-button__main ai-menu__button"
        aria-haspopup="menu"
        aria-expanded={open}
        title={copy.ai.menuTitle}
        onPointerDown={keepFocus}
        onClick={() => setOpen((v) => !v)}
      >
        <AiIcon />
        <span className="ai-menu__label">{copy.ai.menuTitle}</span>
      </button>
      <button
        type="button"
        className="split-button__menu"
        aria-label={copy.ai.menuTitle}
        aria-haspopup="menu"
        aria-expanded={open}
        onPointerDown={keepFocus}
        onClick={() => setOpen((v) => !v)}
      >
        <ChevronDownIcon />
      </button>
      <Popover anchor={anchor} open={open} onClose={close} label={copy.ai.menuTitle} align="end" className="popover--menu">
        <div className="menu" role="menu">
          <MenuItem
            icon={<FormulaIcon size={18} />}
            label={ui.capturingFormula ? copy.ai.formulaCaptureExit : copy.ai.formulaCapture}
            shortcut={modKey('L', true)}
            disabled={busy || ui.isEmpty}
            onClick={run(() => store.setCapturingFormula(!ui.capturingFormula))}
          />
          <MenuItem
            icon={<DocumentIcon size={18} />}
            label={copy.ai.convertDocument}
            disabled={busy || ui.isEmpty}
            onClick={run(() => void ai.convertDocument())}
          />
          <MenuItem
            icon={<BlocksIcon size={18} />}
            label={aiAssisted ? copy.ai.segmentBlocks : copy.ai.labelBlocks}
            disabled={busy || ui.strokeCount === 0}
            onClick={run(() => ai.recognizeBlocks())}
          />
          <div className="menu__separator" role="separator" />
          <MenuItem icon={<SettingsIcon size={18} />} label={copy.actions.openSettings} shortcut={modKey(',')} onClick={run(() => ai.openSettings())} />
        </div>
      </Popover>
    </div>
  );
}
