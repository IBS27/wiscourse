import * as React from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";

const Dialog = DialogPrimitive.Root;
const DialogClose = DialogPrimitive.Close;
const DialogTitle = DialogPrimitive.Title;
const DialogDescription = DialogPrimitive.Description;

function DialogContent({
  className,
  children,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content>) {
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="ui-overlay fixed inset-0 z-50 bg-black/30 backdrop-blur-[2px] dark:bg-black/55" />
      <DialogPrimitive.Content
        className={cn(
          "ui-dialog fixed top-[12vh] left-1/2 z-50 w-[calc(100%-2rem)] max-w-[612px] -translate-x-1/2 overflow-hidden rounded-[10px] border border-line bg-surface text-ink shadow-float outline-none",
          className,
        )}
        {...props}
      >
        {children}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}

export { Dialog, DialogClose, DialogContent, DialogTitle, DialogDescription };
