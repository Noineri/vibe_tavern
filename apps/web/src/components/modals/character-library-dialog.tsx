import { useT } from "../../i18n/context.js";
import { CharacterLibraryPanel, type CharacterLibraryPanelProps } from "../layout/character-library-panel.js";
import { BottomSheet } from "../shared/BottomSheet.js";
import { Modal } from "../shared/Modal.js";
import { modalPanelCls } from "../shared/modal-helpers.js";
import { cn } from "../../lib/cn.js";

interface CharacterLibraryDialogProps extends CharacterLibraryPanelProps {
  open: boolean;
  onClose: () => void;
  touch: boolean;
}

export function CharacterLibraryDialog({ open, onClose, touch, ...panelProps }: CharacterLibraryDialogProps) {
  const { t } = useT();
  if (touch) {
    return <BottomSheet open={open} onClose={onClose} title={t("character_library")}>
      {open && <div className="flex h-[80dvh] min-h-0 flex-col"><CharacterLibraryPanel {...panelProps} /></div>}
    </BottomSheet>;
  }
  return <Modal open={open} onClose={onClose} title={t("character_library")} onOpenAutoFocus={panelProps.initialCharacterId ? (event) => event.preventDefault() : undefined}>
    {open && <div className={cn(modalPanelCls, "flex h-[min(80dvh,800px)] w-[min(90vw,900px)] flex-col")}>
      <CharacterLibraryPanel {...panelProps} onClose={onClose} />
    </div>}
  </Modal>;
}
