import { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { type ReactNode, type RefObject, useEffect, useState } from "react";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Drawer, DrawerClose, DrawerContent, DrawerTitle } from "@/components/ui/drawer";
import { Popover, PopoverContent, PopoverTitle } from "@/components/ui/popover";
import { Icon } from "./Icon.tsx";

// Mounted after its button: an anchor not in the page (none drawn) gets the centred Dialog.
const kindOf = (phone: boolean, at: { readonly ref: RefObject<HTMLElement | null> } | undefined) =>
  phone ? "drawer" : at?.ref.current?.isConnected === true ? "popover" : "dialog";

/**
 * The prototype's sheet (a head with the title and a close button, a body, a foot) in shadcn's
 * overlays: a Drawer from the bottom on a phone; elsewhere a Popover at `at`, or a centred
 * Dialog when nothing anchors it. Base UI keeps the focus inside, closes on Esc and on a press
 * outside, and gives the focus back. Mounting it opens it; `onClose` asks the caller to unmount it.
 */
export function Panel(props: {
  phone: boolean;
  /** The element the desktop popover drops from, and the side of it: the top bar's drops below. */
  at?: { readonly ref: RefObject<HTMLElement | null>; readonly side: "top" | "bottom" };
  title: ReactNode;
  /** The title's id: the panel is labelled by it. */
  titleId: string;
  wide?: boolean;
  /** Where the focus goes on open, in place of the first control. */
  initialFocus?: RefObject<HTMLElement | null>;
  onClose: () => void;
  children: ReactNode;
  foot: ReactNode;
}) {
  // The kind it opened as, kept until it is unmounted: swapping one open modal for another left
  // the first one's aria-hidden and inert on the page (D11 1). A width or anchor change closes it.
  const [kind] = useState(() => kindOf(props.phone, props.at));
  // The anchor at the width it had on open: the model button's label grows with the effort
  // picked inside, and the end-aligned popover moved with it, the slider out from under a drag.
  const [anchor] = useState(() => {
    const el = props.at?.ref.current;
    if (el == null) return undefined;
    const width = el.getBoundingClientRect().width;
    return {
      contextElement: el,
      getBoundingClientRect: () => {
        const r = el.getBoundingClientRect();
        return {
          x: r.left,
          y: r.top,
          left: r.left,
          top: r.top,
          bottom: r.bottom,
          height: r.height,
          width,
          right: r.left + width,
        };
      },
    };
  });
  // After each commit, not in render: a removed anchor's ref is cleared only then.
  useEffect(() => {
    if (kindOf(props.phone, props.at) !== kind) props.onClose();
  });
  const look = props.wide === true ? "sheet-panel sg-popover wide" : "sheet-panel sg-popover";
  const change = (open: boolean) => {
    if (!open) props.onClose();
  };
  const close = <Icon name="close" size={15} />;
  // Base UI's own default (the first control) when none is named.
  const focus = props.initialFocus ?? true;
  const rest = (
    <>
      <div className="sheet-body">{props.children}</div>
      <div className="sheet-foot">{props.foot}</div>
    </>
  );
  if (kind === "drawer")
    return (
      <Drawer open onOpenChange={change}>
        <DrawerContent className={look} initialFocus={focus}>
          <div className="sheet-head">
            <DrawerTitle id={props.titleId}>{props.title}</DrawerTitle>
            <DrawerClose className="sg-icon-btn" aria-label="關閉">
              {close}
            </DrawerClose>
          </div>
          {rest}
        </DrawerContent>
      </Drawer>
    );
  if (kind === "popover" && props.at !== undefined)
    return (
      // Modal: the page behind takes no presses and the focus stays in, as the sheet did.
      <Popover open onOpenChange={change} modal>
        <PopoverContent
          className={look}
          anchor={anchor ?? props.at.ref}
          side={props.at.side}
          align="end"
          sideOffset={8}
          initialFocus={focus}
        >
          <div className="sheet-head">
            <PopoverTitle id={props.titleId}>{props.title}</PopoverTitle>
            <PopoverPrimitive.Close className="sg-icon-btn" aria-label="關閉">
              {close}
            </PopoverPrimitive.Close>
          </div>
          {rest}
        </PopoverContent>
      </Popover>
    );
  return (
    <Dialog open onOpenChange={change}>
      <DialogContent className={look} showCloseButton={false} initialFocus={focus}>
        <div className="sheet-head">
          <DialogTitle id={props.titleId}>{props.title}</DialogTitle>
          <DialogClose className="sg-icon-btn" aria-label="關閉">
            {close}
          </DialogClose>
        </div>
        {rest}
      </DialogContent>
    </Dialog>
  );
}
