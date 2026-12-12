// shadcn/ui Dialog (Radix), adapted for this app. Don't regenerate it with
// `shadcn add dialog` - that would undo the changes below:
//
// - Clicking or focusing outside never closes a dialog. Only an explicit
//   action (close button, Cancel, ...) or Escape does. This lives here so no
//   single dialog can opt back in.
// - The content renders INSIDE the overlay rather than beside it, so the
//   app's existing `*-overlay` classes (fixed + flex-centred) keep laying their
//   dialog out exactly as before.
// - No default look: every dialog styles itself through its own CSS classes,
//   so the stock shadcn utilities (border, padding, shadow, max-width, ...)
//   would only fight them.
// - Icons are Material Symbols, not lucide-react.
// - The portal targets document.body up front. Radix otherwise waits a render
//   before mounting it, so a dialog's own mount effects would find their refs
//   still null (focusing an input, sizing a canvas, ...).
import { useState } from 'react'
import * as DialogPrimitive from '@radix-ui/react-dialog'

import { cn } from '@/lib/utils'

function Dialog(props) {
  return <DialogPrimitive.Root data-slot="dialog" {...props} />
}

function DialogTrigger(props) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />
}

function DialogPortal({ container = document.body, ...props }) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" container={container} {...props} />
}

function DialogClose(props) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />
}

function DialogOverlay({ className, ...props }) {
  return <DialogPrimitive.Overlay data-slot="dialog-overlay" className={className} {...props} />
}

const preventDefault = event => event.preventDefault()

/**
 * @param {object} props
 * @param {string} [props.overlayClassName] Class for the full-screen overlay the content sits in.
 * @param {import('react').ReactNode} [props.backdrop] Rendered inside the overlay, behind the
 *   content - for a dimming layer that must be a sibling of the dialog rather than its parent.
 * @param {boolean} [props.showCloseButton=true] Adds an X button. Off for dialogs with their own.
 */
function DialogContent({
  className,
  overlayClassName,
  backdrop = null,
  children,
  showCloseButton = true,
  onCloseAutoFocus,
  ...props
}) {
  // Radix returns focus to a DialogTrigger on close. These dialogs are opened
  // from ordinary buttons (no Trigger), so remember what had focus instead.
  // Captured on mount: right for dialogs rendered only while open (all of
  // them today), not for one kept mounted with `open` toggled.
  const [returnFocusTo] = useState(() => document.activeElement)
  const handleCloseAutoFocus = event => {
    onCloseAutoFocus?.(event)
    if (event.defaultPrevented) return
    event.preventDefault()
    if (returnFocusTo?.isConnected) returnFocusTo.focus({ preventScroll: true })
  }

  return (
    <DialogPortal>
      <DialogOverlay className={overlayClassName}>
        {backdrop}
        <DialogPrimitive.Content
          data-slot="dialog-content"
          className={cn('tw:outline-none', className)}
          aria-describedby={undefined}
          {...props}
          onCloseAutoFocus={handleCloseAutoFocus}
          onPointerDownOutside={preventDefault}
          onInteractOutside={preventDefault}
        >
          {children}
          {showCloseButton && (
            <DialogPrimitive.Close
              data-slot="dialog-close"
              className="tw:absolute tw:top-4 tw:right-4 tw:rounded-xs tw:opacity-70 tw:transition-opacity tw:hover:opacity-100 tw:focus:ring-2 tw:focus:ring-ring tw:focus:outline-hidden tw:disabled:pointer-events-none"
            >
              <span className="material-symbols-outlined" aria-hidden="true">close</span>
              <span className="tw:sr-only">Close</span>
            </DialogPrimitive.Close>
          )}
        </DialogPrimitive.Content>
      </DialogOverlay>
    </DialogPortal>
  )
}

function DialogTitle({ className, ...props }) {
  return <DialogPrimitive.Title data-slot="dialog-title" className={className} {...props} />
}

function DialogDescription({ className, ...props }) {
  return <DialogPrimitive.Description data-slot="dialog-description" className={className} {...props} />
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
}
