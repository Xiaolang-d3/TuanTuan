import { useRef } from "react";
import { ActionButton } from "../../components/ui";
import { AlertDialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "../../components/ui/Dialog";

export type PendingAction = {
  title: string;
  description: string;
  confirmLabel: string;
  run: () => void;
};

/** 不可撤销操作的确认弹窗：默认聚焦“取消”，确认后先关闭再执行。 */
export function ConfirmAction({ action, onClose }: { action: PendingAction | null; onClose: () => void }) {
  const cancel = useRef<HTMLButtonElement>(null);
  return (
    <AlertDialog open={action !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="action-dialog is-delete" backdropClassName="action-dialog-backdrop" aria-modal="true" initialFocus={cancel}>
        <div className="action-dialog-heading">
          <div>
            <DialogTitle>{action?.title}</DialogTitle>
            <DialogDescription>{action?.description}</DialogDescription>
          </div>
        </div>
        <div className="action-dialog-actions">
          <DialogClose ref={cancel} render={<ActionButton variant="ghost" />}>取消</DialogClose>
          <ActionButton variant="danger" onClick={() => { onClose(); action?.run(); }}>{action?.confirmLabel}</ActionButton>
        </div>
      </DialogContent>
    </AlertDialog>
  );
}
