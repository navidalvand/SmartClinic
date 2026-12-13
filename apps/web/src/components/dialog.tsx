"use client";

import { Dialog } from "@base-ui/react/dialog";
import { X } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "./ui";

export function InfoDialog({
  title,
  trigger,
  description,
  children,
}: {
  title: string;
  trigger: string;
  description: string;
  children?: ReactNode;
}) {
  return (
    <Dialog.Root>
      <Dialog.Trigger render={<Button variant="outline" />}>{trigger}</Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Backdrop className="dialog-backdrop" />
        <Dialog.Popup className="dialog-popup">
          <div className="row row-between">
            <Dialog.Title className="dialog-title">{title}</Dialog.Title>
            <Dialog.Close render={<Button variant="ghost" aria-label="Close dialog" />}>
              <X size={20} aria-hidden="true" />
            </Dialog.Close>
          </div>
          <Dialog.Description className="muted">{description}</Dialog.Description>
          {children}
          <Dialog.Close render={<Button variant="primary" />}>Done</Dialog.Close>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
