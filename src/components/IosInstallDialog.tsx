import { Dialog } from '@base-ui/react/dialog';
import { Export, PlusSquare, X } from '@phosphor-icons/react';

interface IosInstallDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function IosInstallDialog({ open, onOpenChange }: IosInstallDialogProps) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-[#1F1B16]/45 backdrop-blur-xs transition-opacity" />
        <Dialog.Popup className="fixed right-[max(16px,env(safe-area-inset-right))] bottom-[max(16px,env(safe-area-inset-bottom))] left-[max(16px,env(safe-area-inset-left))] z-50 mx-auto max-w-[380px] rounded-3xl border border-[#1F1B16]/12 bg-[#FAF6EE] p-5 text-[#1F1B16] shadow-2xl select-none">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <img
                src="/apple-touch-icon.png"
                alt=""
                aria-hidden="true"
                className="h-10 w-10 shrink-0 rounded-xl shadow-xs ring-1 ring-[#1F1B16]/10"
              />
              <div>
                <Dialog.Title className="font-display text-[17px] font-semibold leading-tight text-[#1F1B16]">
                  Installer Lézarde
                </Dialog.Title>
                <Dialog.Description className="text-xs text-[#5C544B]">
                  Accès plein écran depuis ton écran d’accueil
                </Dialog.Description>
              </div>
            </div>

            <Dialog.Close
              aria-label="Fermer"
              className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-[#5C544B] transition hover:bg-[#EAE0CF] hover:text-[#1F1B16]"
            >
              <X weight="bold" size={16} aria-hidden="true" />
            </Dialog.Close>
          </div>

          <ol className="mt-4 flex flex-col gap-2.5 text-[13px] leading-snug text-[#1F1B16]">
            <li className="flex items-center gap-3 rounded-2xl bg-white/90 px-3.5 py-2.5 ring-1 ring-[#1F1B16]/8">
              <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#FEF3C7] text-[#E8921A]">
                <Export weight="bold" size={17} aria-hidden="true" />
              </span>
              <span>
                1. Touche <strong className="font-semibold">Partager</strong> dans la barre de Safari.
              </span>
            </li>
            <li className="flex items-center gap-3 rounded-2xl bg-white/90 px-3.5 py-2.5 ring-1 ring-[#1F1B16]/8">
              <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#FEF3C7] text-[#E8921A]">
                <PlusSquare weight="bold" size={17} aria-hidden="true" />
              </span>
              <span>
                2. Choisis <strong className="font-semibold">Sur l’écran d’accueil</strong> puis{' '}
                <strong className="font-semibold">Ajouter</strong>.
              </span>
            </li>
          </ol>

          <Dialog.Close className="mt-4 inline-flex min-h-10.5 w-full cursor-pointer items-center justify-center rounded-xl bg-[#1F1B16] px-4 text-[13px] font-semibold text-[#FAF6EE] transition hover:bg-[#332d26]">
            Compris
          </Dialog.Close>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
