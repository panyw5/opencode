export function nestedDialogEscape(target: EventTarget | null) {
  if (!(target instanceof Element)) return false
  // An input whose completion list is open (aria-expanded) closes the list
  // on Escape; the dialog stays open.
  if (target.getAttribute("aria-expanded") === "true") return true
  return !!target.closest('[role="dialog"]:not([data-slot="dialog-content"]), [role="menu"]')
}
